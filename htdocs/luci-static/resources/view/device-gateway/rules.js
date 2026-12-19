'use strict';
'require view';
'require form';
'require uci';
'require network';
'require ui';
'require dom';
'require fs';
'require poll';

var config = 'device-gateway';
var statusPath = '/tmp/device-gateway.status';

var BACKEND_TEXT = {
	'Failed to read gateway preset': _('Failed to read gateway preset'),
	'Failed to read DNS preset': _('Failed to read DNS preset'),
	'Legacy gateway migration failed': _('Legacy gateway migration failed'),
	'Unable to create temporary directory': _('Unable to create temporary directory'),
	'Unable to stage DHCP configuration': _('Unable to stage DHCP configuration'),
	'Staged rules were not written completely; original configuration preserved': _('Staged rules were not written completely; original configuration preserved'),
	'Generated DHCP rules failed dnsmasq validation; original configuration preserved': _('Generated DHCP rules failed dnsmasq validation; original configuration preserved'),
	'The system DHCP configuration was modified concurrently; apply again': _('The system DHCP configuration was modified concurrently; apply again'),
	'Synchronization complete; generated rules are unchanged': _('Synchronization complete; generated rules are unchanged'),
	'Unable to write DHCP configuration; original configuration preserved': _('Unable to write DHCP configuration; original configuration preserved'),
	'The new configuration failed to start; previous DHCP configuration restored': _('The new configuration failed to start; previous DHCP configuration restored'),
	'DHCP failed to start and automatic rollback did not pass verification; check the system log': _('DHCP failed to start and automatic rollback did not pass verification; check the system log'),
	'DHCP rules loaded; waiting for clients to renew leases': _('DHCP rules loaded; waiting for clients to renew leases')
};

var BACKEND_PATTERNS = [
	{ re: /^Unable to generate DHCP rule \((.+)\); original configuration preserved$/, fmt: _('Unable to generate DHCP rule (%s); original configuration preserved') },
	{ re: /^Gateway preset for rule (\S+) does not exist or is invalid$/, fmt: _('Gateway preset for rule %s does not exist or is invalid') },
	{ re: /^Invalid MAC address in rule (\S+): (.+)$/, fmt: _('Invalid MAC address in rule %s: %s') },
	{ re: /^Invalid fixed IP in rule (\S+): (.+)$/, fmt: _('Invalid fixed IP in rule %s: %s') },
	{ re: /^Invalid gateway in rule (\S+): (.+)$/, fmt: _('Invalid gateway in rule %s: %s') },
	{ re: /^Duplicate MAC address: (.+)$/, fmt: _('Duplicate MAC address: %s') },
	{ re: /^Duplicate fixed IP: (.+)$/, fmt: _('Duplicate fixed IP: %s') },
	{ re: /^Invalid DNS preset in rule (\S+)$/, fmt: _('Invalid DNS preset in rule %s') },
	{ re: /^Custom DNS for rule (\S+) is empty$/, fmt: _('Custom DNS for rule %s is empty') },
	{ re: /^Invalid DNS server in rule (\S+): (.+)$/, fmt: _('Invalid DNS server in rule %s: %s') },
	{ re: /^(\S+) is already used by another system static lease$/, fmt: _('%s is already used by another system static lease') },
	{ re: /^(\S+) conflicts with an existing DHCP configuration name$/, fmt: _('%s conflicts with an existing DHCP configuration name') },
	{ re: /^(\S+) already has a system static lease \((.+)\); adjust the original lease instead$/, fmt: _('%s already has a system static lease (%s); adjust the original lease instead') },
	{ re: /^(\S+) belongs to a multi-MAC static lease, so gateway or DNS cannot be appended separately$/, fmt: _('%s belongs to a multi-MAC static lease, so gateway or DNS cannot be appended separately') },
	{ re: /^(\S+) already has a gateway specified by existing DHCP tag (\S+)$/, fmt: _('%s already has a gateway specified by existing DHCP tag %s') },
	{ re: /^(\S+) already has DNS specified by existing DHCP tag (\S+)$/, fmt: _('%s already has DNS specified by existing DHCP tag %s') },
	{ re: /^(\S+) conflicts with an existing DHCP tag name$/, fmt: _('%s conflicts with an existing DHCP tag name') }
];

function backendText(text) {
	if (typeof text !== 'string')
		return text;
	var prefix = '';
	if (text.indexOf('Error:') === 0) {
		prefix = _('Error:');
		text = text.slice(6);
	}
	if (BACKEND_TEXT[text])
		return prefix + BACKEND_TEXT[text];
	for (var i = 0; i < BACKEND_PATTERNS.length; i++) {
		var match = text.match(BACKEND_PATTERNS[i].re);
		if (match)
			return prefix + BACKEND_PATTERNS[i].fmt.format.apply(BACKEND_PATTERNS[i].fmt, match.slice(1));
	}
	return prefix + text;
}

function backendStatusText(value) {
	var stamp = value.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) · ([\s\S]*)$/);
	if (!stamp)
		return backendText(value);
	return stamp[1] + ' · ' + backendText(stamp[2]);
}

function isIPv4(ip) {
	var parts = ip.split('.');
	return parts.length === 4 && parts.every(function(octet) {
		return /^(0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255;
	});
}

function saveMaps() {
	var tasks = [];
	document.getElementById('maincontent').querySelectorAll('.cbi-map').forEach(function(map) {
		tasks.push(dom.callClassMethod(map, 'save'));
	});
	return Promise.all(tasks);
}

return view.extend({
	handleSave: function() {
		// LuCI's "Save" action only stages changes. Do not rebuild dnsmasq here:
		// /etc/config/device-gateway still contains the previously committed data.
		return saveMaps();
	},

	handleSaveApply: function(ev, mode) {
		if (this.gatewayChanges && !this.gatewayChanges())
			return Promise.resolve();
		return saveMaps()
			.then(function() { return ui.changes.apply(mode == '0'); });
	},

	load: function() {
		return Promise.all([
			uci.load('device-gateway'),
			network.getHostHints(),
			network.getNetwork('lan'),
			fs.read(statusPath).catch(function() { return ''; })
		]);
	},

	render: function(data) {
		var hints = data[1];
		var lan = data[2];
		var lanIp = lan ? lan.getIPAddr() : null;
		var hosts = {};
		var m = new form.Map('device-gateway', _('Device Gateway'),
			_('Assign fixed IPv4 addresses, gateways, and DNS servers to selected devices. When both gateway and DNS are inherited, only the fixed IP address is assigned. IPv6 is configured separately by the system.'));

		var g = m.section(form.NamedSection, 'main', 'settings', _('Global settings'));
		g.anonymous = true;
		g.addremove = false;

		var o = g.option(form.Flag, 'enabled', _('Enable device gateway rules'));
		o.default = '1';
		o.rmempty = false;
		o.description = _('When disabled, DHCP tags generated by this plugin are removed while existing user-created static leases are preserved.');

		var presets = m.section(form.TableSection, 'gateway_preset', _('Gateway presets'));
		presets.anonymous = true;
		presets.addremove = true;
		var defaultGatewayLabel = lanIp ? _('Default gateway · %s').format(lanIp) : _('Default gateway');
		function isDefaultAddress(address) {
			return Boolean(lanIp && address === lanIp);
		}
		presets.filter = function(id) {
			return !isDefaultAddress(uci.get(config, id, 'address'));
		};
		presets.description = lanIp
			? _('Default gateway · %s (current LAN address, read-only)').format(lanIp)
			: _('Default gateway (inherits DHCP settings from the current network)');
		presets.renderSectionAdd = function() { return E([]); };
		var renderPresets = presets.renderContents;
		presets.renderContents = function() {
			var section = renderPresets.apply(this, arguments);
			var table = section.querySelector('table');
			var labelInput = E('input', { type: 'text', 'class': 'cbi-input-text', style: 'width:100%', placeholder: _('Example: Bypass router A'), 'aria-label': _('Bypass router name') });
			var addressInput = E('input', { type: 'text', 'class': 'cbi-input-text', style: 'width:100%', placeholder: _('IPv4 address'), 'aria-label': _('Bypass router IPv4 address') });
			var error = E('div', { role: 'alert' });
			function openForm() {
				entry.style.display = '';
				opener.style.display = 'none';
				open.setAttribute('aria-expanded', 'true');
				labelInput.focus();
			}
			var open = E('button', {
				type: 'button', 'class': 'btn cbi-button cbi-button-neutral',
				title: _('Add bypass router form'),
				'aria-expanded': 'false', 'aria-controls': 'device-gateway-preset-form',
				disabled: m.readonly || null,
				click: openForm
			}, _('Add'));
			var confirm = E('button', {
				type: 'button', 'class': 'cbi-button cbi-button-add',
				disabled: m.readonly || null,
				click: function() {
					if (entry.style.display === 'none') {
						openForm();
						return;
					}
					var label = labelInput.value.trim();
					var address = addressInput.value.trim();
					var invalid = !label ? _('Enter a preset name.')
						: !isIPv4(address) ? _('Enter a valid IPv4 address.')
						: isDefaultAddress(address) ? _('This is the default gateway address, so no separate preset is needed.')
						: presetAddressExists(null, address) ? _('This address already exists in the gateway presets.') : '';
					error.textContent = invalid;
					if (invalid)
						return;

					confirm.disabled = true;
					return m.save(function() {
						var key = 'gw_' + Date.now().toString(36);
						while (uci.get(config, key))
							key += 'x';
						uci.add(config, 'gateway_preset', key);
						uci.set(config, key, 'label', label);
						uci.set(config, key, 'address', address);
					}).catch(function() {
						confirm.disabled = false;
					});
				}
			}, _('Add gateway'));
			var cancel = E('button', {
				type: 'button', 'class': 'btn cbi-button',
				click: function() {
					labelInput.value = '';
					addressInput.value = '';
					error.textContent = '';
					entry.style.display = 'none';
					opener.style.display = '';
					open.setAttribute('aria-expanded', 'false');
					open.focus();
				}
			}, _('Cancel'));
			function presetActionCell(button) {
				return E('td', { 'class': 'td cbi-section-table-cell nowrap cbi-section-actions' }, E('div', {}, button));
			}
			var opener = E('tr', { 'class': 'tr cbi-section-table-row' }, [
				E('td', { 'class': 'td' }),
				E('td', { 'class': 'td' }),
				presetActionCell(open)
			]);
			var entry = E('tr', { 'class': 'tr cbi-section-table-row', id: 'device-gateway-preset-form', style: 'display:none' }, [
				E('td', { 'class': 'td cbi-value-field cbi-section-table-cell', 'data-title': _('Name') }, labelInput),
				E('td', { 'class': 'td cbi-value-field cbi-section-table-cell', 'data-title': _('IPv4 address') }, addressInput),
				presetActionCell(cancel)
			]);
			var rows = table.tBodies[0] || table.createTBody();
			rows.append(opener, entry);
			var actions = E('div', { 'class': 'cbi-section-create cbi-tblsection-create' }, [confirm, error]);
			section.appendChild(actions);
			return section;
		};
		var presetName = presets.option(form.Value, 'label', _('Name'));
		presetName.editable = true;
		presetName.rmempty = false;
		var presetIp = presets.option(form.Value, 'address', _('IPv4 address'));
		presetIp.editable = true;
		presetIp.rmempty = false;
		presetIp.datatype = 'ip4addr';
		function presetAddressExists(id, value) {
			return presets.cfgsections().some(function(other) {
				return other !== id && (presetIp.formvalue(other) || uci.get(config, other, 'address')) === value;
			});
		}
		presetIp.validate = function(id, value) {
			if (!isIPv4(value))
				return _('Enter a valid IPv4 address.');
			if (isDefaultAddress(value))
				return _('This is the default gateway address, so no separate preset is needed.');
			return presetAddressExists(id, value) ? _('This address already exists in the gateway presets.') : true;
		};

		var s = m.section(form.TableSection, 'rule', _('Device rules'));
		s.anonymous = true;
		s.addremove = true;
		s.sortable = true;
		s.nodescriptions = true;
		s.addbtntitle = _('Add device');
		s.description = _('Fixed private MAC addresses work correctly. If a phone rotates randomized MAC addresses, set the private address mode for that Wi-Fi network to "fixed" first.');

		o = s.option(form.Flag, 'enabled', _('Enable'));
		o.default = '1';
		o.rmempty = false;
		o.editable = true;

		var nameOpt = s.option(form.Value, 'name', _('Device name'));
		nameOpt.placeholder = _('Example: Living room TV');
		nameOpt.rmempty = true;
		nameOpt.editable = true;

		var mac = s.option(form.ListValue, 'mac', _('Device / MAC'));
		mac.editable = true;
		mac.rmempty = false;
		mac.datatype = 'macaddr';
		mac.description = _('Select an online device or enter a MAC address manually.');
		hints.getMACHints(false).forEach(function(hint) {
			var value = hint[0].toLowerCase();
			var ip = hints.getIPAddrByMACAddr(hint[0]);
			var label = [hint[1], ip, hint[0]].filter(function(v) { return v; }).join(' · ');
			hosts[value] = { name: hint[1], ip: ip };
			mac.value(value, label);
		});
		mac.cfgvalue = function(section_id) {
			return (uci.get('device-gateway', section_id, 'mac') || '').toLowerCase();
		};
		mac.validate = function(section_id, value) {
			value = (value || '').toLowerCase();
			for (var i = 0; i < s.cfgsections().length; i++) {
				var sid = s.cfgsections()[i];
				if (sid != section_id && (mac.formvalue(sid) || '').toLowerCase() == value)
					return _('A rule for this MAC address already exists.');
			}
			return true;
		};

		mac.write = function(section_id, value) {
			value = value.toLowerCase();
			uci.set('device-gateway', section_id, 'mac', value);
			if (!uci.get('device-gateway', section_id, 'name')) {
				var hostname = hints.getHostnameByMACAddr(value);
				if (hostname)
					uci.set('device-gateway', section_id, 'name', hostname);
			}
			if (!uci.get('device-gateway', section_id, 'ip')) {
				var ip = hints.getIPAddrByMACAddr(value);
				if (ip)
					uci.set('device-gateway', section_id, 'ip', ip);
			}
		};

		var ipOpt = s.option(form.Value, 'ip', _('Fixed IP'));
		ipOpt.datatype = 'ip4addr';
		ipOpt.rmempty = false;
		ipOpt.placeholder = _('Filled automatically after selecting a device');
		ipOpt.editable = true;
		ipOpt.validate = function(section_id, value) {
			for (var i = 0; i < s.cfgsections().length; i++) {
				var sid = s.cfgsections()[i];
				if (sid != section_id && ipOpt.formvalue(sid) == value)
					return _('This fixed IP is already used by another rule.');
			}
			return true;
		};

		mac.onchange = function(ev, section_id, value) {
			var host = hosts[(value || '').toLowerCase()] || {};
			var ipElem = ipOpt.getUIElement(section_id);
			var nameElem = nameOpt.getUIElement(section_id);
			if (ipElem && host.ip)
				ipElem.setValue(host.ip);
			if (nameElem && !nameElem.getValue() && host.name)
				nameElem.setValue(host.name);
		};

		var gateway = s.option(form.ListValue, 'gateway_mode', _('Device Gateway'));
		gateway.editable = true;
		gateway.rmempty = false;
		gateway.default = 'inherit';
		var renderGateway = gateway.renderWidget;
		gateway.renderWidget = function(id, index, value) {
			this.keylist = [];
			this.vallist = [];
			this.value('inherit', defaultGatewayLabel);
			uci.sections(config, 'gateway_preset').forEach(function(preset) {
				if (preset.label && preset.address && !isDefaultAddress(preset.address))
					gateway.value(preset['.name'], preset.label + ' · ' + preset.address);
			});
			if (value && this.keylist.indexOf(value) < 0)
				this.value(value, value.indexOf('legacy:') === 0
					? _('Legacy rule · %s').format(value.slice(7))
					: _('Missing preset · %s').format(value));
			return renderGateway.call(this, id, index, value);
		};
		gateway.cfgvalue = function(id) {
			var mode = uci.get(config, id, 'gateway_mode');
			var legacy = uci.get(config, id, 'gateway');
			// Present the migrated main-router preset as the single default choice.
			// Keep its stored binding until the user changes this device's selection.
			if (isDefaultAddress(mode ? uci.get(config, mode, 'address') : legacy))
				return 'inherit';
			return mode || (legacy ? 'legacy:' + legacy : 'inherit');
		};
		gateway.write = function(id, value) {
			if (value.indexOf('legacy:') === 0) {
				uci.unset(config, id, 'gateway_mode');
				uci.set(config, id, 'gateway', value.slice(7));
			}
			else {
				uci.set(config, id, 'gateway_mode', value);
				uci.unset(config, id, 'gateway');
			}
		};
		function references(id) {
			return s.cfgsections().filter(function(rule) {
				return (gateway.formvalue(rule) || gateway.cfgvalue(rule)) === id;
			}).length;
		}
		var removePreset = presets.handleRemove;
		presets.handleRemove = function(id, ev) {
			if (references(id)) {
				ui.addNotification(null, E('p', _('This preset is still used by devices. Change the gateway for those devices first.')));
				return Promise.resolve();
			}
			return removePreset.call(this, id, ev);
		};
		this.gatewayChanges = function() {
			var affected = presets.cfgsections().filter(function(id) {
				var current = uci.get(config, id, 'address');
				return current && current !== presetIp.formvalue(id);
			}).reduce(function(count, id) { return count + references(id); }, 0);
			return !affected || window.confirm(_('Changing this gateway preset affects %s devices. Continue applying?').format(affected));
		};

		var dnsChoices = {
			inherit: _('Inherit DNS from the current network'),
			ali: _('Ali DNS · 223.5.5.5 / 223.6.6.6'),
			tencent: _('Tencent DNSPod · 119.29.29.29'),
			'114': _('114 DNS · 114.114.114.114')
		};
		function isDnsChoice(value) {
			return Object.prototype.hasOwnProperty.call(dnsChoices, value);
		}
		var dnsOpt = s.option(form.Value, 'dns_mode', _('Custom DNS'));
		dnsOpt.rmempty = false;
		dnsOpt.editable = true;
		dnsOpt.default = 'inherit';
		['inherit', 'ali', 'tencent', '114'].forEach(function(mode) {
			dnsOpt.value(mode, dnsChoices[mode]);
		});
		dnsOpt.validate = function(id, value) {
			if (isDnsChoice(value))
				return true;
			return value.trim() && value.trim().split(/[\s,]+/).every(isIPv4)
				? true : _('Enter one or more IPv4 DNS servers, separated by commas.');
		};
		dnsOpt.cfgvalue = function(id) {
			var mode = uci.get(config, id, 'dns_mode');
			if (isDnsChoice(mode))
				return mode;
			var value = uci.get(config, id, 'dns');
			return (Array.isArray(value) ? value.join(', ') : value) || 'inherit';
		};
		dnsOpt.write = function(id, value) {
			if (isDnsChoice(value)) {
				uci.set(config, id, 'dns_mode', value);
			}
			else {
				uci.set(config, id, 'dns_mode', 'custom');
				uci.set(config, id, 'dns', value.trim().split(/[\s,]+/).join(','));
			}
		};

		var status = E('p');
		var statusSummary = E('summary', { style: 'cursor:pointer' }, _('DHCP synchronization log'));
		var diagnostics = E('details', { 'class': 'cbi-section' }, [statusSummary, status,
			E('p', {}, _('This is the router-side rule loading log. Devices receive the new parameters when their DHCP leases are renewed.'))
		]);
		function showStatus(value) {
			var next = value.trim() || _('No background synchronization records yet.');
			if (next === status.textContent)
				return;
			var failed = next.indexOf('Error:') >= 0;
			status.textContent = backendStatusText(next);
			statusSummary.textContent = failed ? _('DHCP synchronization failed') : _('DHCP synchronization log');
			if (failed)
				diagnostics.open = true;
		}
		showStatus(data[3]);
		poll.add(function() {
			return fs.read(statusPath).then(showStatus).catch(function() {});
		}, 5);
		return m.render().then(function(content) {
			return E('div', {}, [content, diagnostics]);
		});
	}
});

