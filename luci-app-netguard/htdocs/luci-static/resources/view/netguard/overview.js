'use strict';
'require view';
'require rpc';
'require poll';
'require ui';

var callGetStatus = rpc.declare({
	object: 'luci.netguard',
	method: 'get_status',
	expect: {}
});

var callSetGlobal = rpc.declare({
	object: 'luci.netguard',
	method: 'set_global',
	params: ['enabled', 'block_proxy', 'boot_delay', 'sync_interval', 'only_online', 'web_refresh', 'apply'],
	expect: {}
});

var callAddDevice = rpc.declare({
	object: 'luci.netguard',
	method: 'add_device',
	params: ['name', 'mac', 'ip'],
	expect: {}
});

var callDeleteDevice = rpc.declare({
	object: 'luci.netguard',
	method: 'delete_device',
	params: ['key'],
	expect: {}
});

var callSetDevice = rpc.declare({
	object: 'luci.netguard',
	method: 'set_device',
	params: ['key', 'name', 'override'],
	expect: {}
});

var callSaveRule = rpc.declare({
	object: 'luci.netguard',
	method: 'save_rule',
	params: ['id', 'key', 'enabled', 'mode', 'days', 'start', 'stop', 'note', 'hostname'],
	expect: {}
});

var callBatchRule = rpc.declare({
	object: 'luci.netguard',
	method: 'batch_rule',
	params: ['macs', 'enabled', 'mode', 'days', 'start', 'stop', 'note'],
	expect: {}
});

var callDeleteRule = rpc.declare({
	object: 'luci.netguard',
	method: 'delete_rule',
	params: ['id'],
	expect: {}
});

var callToggleRule = rpc.declare({
	object: 'luci.netguard',
	method: 'toggle_rule',
	params: ['id', 'enabled'],
	expect: {}
});

var callResetTraffic = rpc.declare({
	object: 'luci.netguard',
	method: 'reset_traffic',
	params: ['mac'],
	expect: {}
});

var WEEKDAY_NAMES = {
	1: '周一',
	2: '周二',
	3: '周三',
	4: '周四',
	5: '周五',
	6: '周六',
	7: '周日'
};

function formatBytes(bytes) {
	var n = Number(bytes) || 0;
	if (n < 1024) return n + ' B';
	if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
	if (n < 1073741824) return (n / 1048576).toFixed(2) + ' MB';
	return (n / 1073741824).toFixed(2) + ' GB';
}

function formatRate(bps) {
	var n = Number(bps) || 0;
	if (n < 1024) return n + ' B/s';
	if (n < 1048576) return (n / 1024).toFixed(1) + ' KB/s';
	return (n / 1048576).toFixed(2) + ' MB/s';
}

function ipToNum(ip) {
	if (!ip) return 4294967295;
	var p = String(ip).split('.');
	if (p.length !== 4) return 4294967295;
	return ((Number(p[0]) * 256 + Number(p[1])) * 256 + Number(p[2])) * 256 + Number(p[3]);
}

function formatDaysText(daysStr) {
	var clean = String(daysStr || '1 2 3 4 5 6 7').trim();
	if (clean === '1 2 3 4 5 6 7') return '每天';
	if (clean === '1 2 3 4 5') return '工作日';
	if (clean === '6 7') return '周末';
	var parts = clean.split(/\s+/);
	var out = [];
	for (var i = 0; i < parts.length; i++) {
		var w = WEEKDAY_NAMES[Number(parts[i])];
		if (w) out.push(w);
	}
	return out.length ? out.join('、') : '每天';
}

function statusInfo(dev) {
	if (!dev) return { text: '未知', cls: 'ng-badge-muted' };
	if (dev.protected) {
		return {
			text: dev.protect_role === 'gateway' ? '上级网关(受保护)' : '路由本机(受保护)',
			cls: 'ng-badge-info'
		};
	}
	if (dev.blocked) {
		if (dev.reason === 'manual_block') return { text: '手动断网中', cls: 'ng-badge-danger' };
		if (dev.reason === 'schedule_outside_allow') return { text: '非允许时段(断网)', cls: 'ng-badge-danger' };
		return { text: '定时断网中', cls: 'ng-badge-danger' };
	}
	if (dev.override === 'force_allow') {
		return { text: '临时放行中', cls: 'ng-badge-warn' };
	}
	return { text: '正常联网', cls: 'ng-badge-ok' };
}

function showToast(msg, type) {
	ui.addNotification(null, E('p', {}, msg), type || 'info');
}

function checkRpcResult(res, errMsg) {
	if (res && res.ok === false) {
		showToast(res.error || errMsg || '操作失败', 'error');
		return false;
	}
	return true;
}

function extractForm(data) {
	var d = data || {};
	return {
		enabled: d.enabled !== false,
		block_proxy: d.block_proxy === true,
		boot_delay: String(d.boot_delay !== undefined ? d.boot_delay : 60),
		sync_interval: String(d.sync_interval !== undefined ? d.sync_interval : 3600),
		only_online: d.only_online !== false,
		web_refresh: String(d.web_refresh !== undefined ? d.web_refresh : 0)
	};
}

return view.extend({
	load: function() {
		return callGetStatus().catch(function(err) {
			return { error: String(err && err.message ? err.message : err) };
		});
	},

	render: function(initialData) {
		var self = this;
		this.state = {
			data: initialData || {},
			form: extractForm(initialData),
			dirty: false,
			search: '',
			selectedKeys: {},
			modalOpen: false
		};
		this.pollFn = null;
		this.pollActiveInterval = 0;

		var root = E('div', { 'class': 'ng-wrap' }, [
			this.renderStyles(),
			E('h2', { 'class': 'ng-title' }, '上网时间控制与设备监控'),
			E('div', { 'id': 'ng-summary', 'class': 'ng-card' }),
			E('div', { 'id': 'ng-toolbar', 'class': 'ng-card ng-toolbar' }),
			E('div', { 'id': 'ng-table-box', 'class': 'ng-card ng-table-box' })
		]);

		this.rootEl = root;
		this.refreshUI();
		this.updatePollTimer(Number(this.state.form.web_refresh) || 0);

		return root;
	},

	updatePollTimer: function(sec) {
		var self = this;
		var target = Number(sec) || 0;
		if (target === this.pollActiveInterval)
			return;
		if (this.pollFn) {
			try { poll.remove(this.pollFn); } catch (e) {}
			this.pollFn = null;
		}
		this.pollActiveInterval = 0;
		if (target > 0) {
			this.pollFn = function() {
				if (self.state.modalOpen)
					return Promise.resolve();
				return self.reloadData(true);
			};
			poll.add(this.pollFn, target);
			this.pollActiveInterval = target;
		}
	},

	saveGlobalSettings: function(doApply) {
		var self = this;
		var f = this.state.form;
		return callSetGlobal(
			Boolean(f.enabled),
			Boolean(f.block_proxy),
			String(f.boot_delay),
			String(f.sync_interval),
			Boolean(f.only_online),
			String(f.web_refresh),
			Boolean(doApply)
		).then(function(res) {
			if (!checkRpcResult(res, '保存配置失败'))
				return;
			self.state.dirty = false;
			self.updatePollTimer(Number(f.web_refresh) || 0);
			showToast(doApply ? '配置已保存并应用（/etc/config/netguard）' : '配置已保存到 /etc/config/netguard');
			return self.reloadData(true);
		});
	},

	handleSaveApply: function() {
		return this.saveGlobalSettings(true);
	},

	handleSave: function() {
		return this.saveGlobalSettings(false);
	},

	handleReset: function() {
		this.state.form = extractForm(this.state.data);
		this.state.dirty = false;
		this.updatePollTimer(Number(this.state.form.web_refresh) || 0);
		this.refreshUI();
		showToast('已重置为已保存的配置');
	},

	renderStyles: function() {
		return E('style', {}, [
			'.ng-wrap { font-size: 13px; }',
			'.ng-title { margin-bottom: 12px; }',
			'.ng-card { border: 1px solid rgba(128,128,128,0.22); border-radius: 6px; padding: 12px 14px; margin-bottom: 12px; background: rgba(128,128,128,0.03); }',
			'.ng-stats-row { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; justify-content: space-between; margin-bottom: 10px; }',
			'.ng-pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }',
			'.ng-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; background: rgba(128,128,128,0.12); font-size: 12px; }',
			'.ng-pill-dirty { background: rgba(245,158,11,0.2); color: #b45309; font-weight: 500; }',
			'.ng-switches { display: flex; flex-wrap: wrap; gap: 14px 20px; align-items: center; padding-top: 8px; border-top: 1px dashed rgba(128,128,128,0.22); }',
			'.ng-switch-item { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-weight: 500; }',
			'.ng-toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }',
			'.ng-toolbar-group { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }',
			'.ng-table-box { overflow-x: auto; padding: 0; }',
			'.ng-table { width: 100%; border-collapse: collapse; min-width: 860px; }',
			'.ng-table th, .ng-table td { padding: 9px 10px; text-align: left; border-bottom: 1px solid rgba(128,128,128,0.16); vertical-align: middle; }',
			'.ng-table th { font-weight: 600; background: rgba(128,128,128,0.07); white-space: nowrap; }',
			'.ng-table tr:hover td { background: rgba(128,128,128,0.05); }',
			'.ng-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }',
			'.ng-dot-on { background: #22c55e; }',
			'.ng-dot-off { background: #9ca3af; }',
			'.ng-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }',
			'.ng-sub { font-size: 11px; opacity: 0.72; margin-top: 2px; }',
			'.ng-badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 500; white-space: nowrap; }',
			'.ng-badge-ok { background: rgba(34,197,94,0.16); color: #15803d; }',
			'.ng-badge-danger { background: rgba(239,68,68,0.16); color: #b91c1c; }',
			'.ng-badge-warn { background: rgba(245,158,11,0.18); color: #b45309; }',
			'.ng-badge-info { background: rgba(59,130,246,0.16); color: #1d4ed8; }',
			'.ng-badge-muted { background: rgba(128,128,128,0.18); }',
			'.ng-tag-manual { display: inline-block; margin-left: 6px; padding: 1px 5px; border-radius: 3px; font-size: 11px; background: rgba(59,130,246,0.14); color: #1d4ed8; }',
			'.ng-select-sm { font-size: 12px; padding: 2px 6px; border-radius: 4px; border: 1px solid rgba(128,128,128,0.3); background: transparent; cursor: pointer; }',
			'.ng-ops { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }',
			'.ng-btn-xs { padding: 3px 8px; font-size: 12px; line-height: 1.4; }',
			'.ng-day-grid { display: flex; flex-wrap: wrap; gap: 10px; margin: 6px 0; }',
			'.ng-day-chip { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }',
			'.ng-rule-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border: 1px solid rgba(128,128,128,0.22); border-radius: 5px; margin-bottom: 6px; }',
			'.ng-form-grid { display: grid; grid-template-columns: 110px 1fr; gap: 10px 12px; align-items: center; margin-top: 10px; }',
			'.ng-empty { padding: 24px; text-align: center; opacity: 0.7; }'
		].join('\n'));
	},

	reloadData: function(silent) {
		var self = this;
		return callGetStatus().then(function(data) {
			if (data && data.devices) {
				self.state.data = data;
				if (!self.state.dirty) {
					self.state.form = extractForm(data);
					self.updatePollTimer(Number(self.state.form.web_refresh) || 0);
				}
				self.refreshUI();
			}
		}).catch(function(err) {
			if (!silent)
				showToast('刷新设备列表失败: ' + String(err), 'error');
		});
	},

	refreshUI: function() {
		this.renderSummary();
		this.renderToolbar();
		this.renderTable();
	},

	renderSummary: function() {
		var self = this;
		var box = this.rootEl.querySelector('#ng-summary');
		var d = this.state.data || {};
		var f = this.state.form;
		if (d.error) {
			box.innerHTML = '';
			box.appendChild(E('div', { 'class': 'ng-badge ng-badge-danger' }, '后端连接异常: ' + d.error));
			return;
		}

		var dowName = WEEKDAY_NAMES[Number(d.now_dow)] || '';
		var enabledCb = E('input', {
			type: 'checkbox',
			checked: f.enabled ? 'checked' : null
		});
		enabledCb.addEventListener('change', function() {
			f.enabled = enabledCb.checked;
			self.state.dirty = true;
			self.renderSummary();
		});

		var proxyCb = E('input', {
			type: 'checkbox',
			checked: f.block_proxy ? 'checked' : null
		});
		proxyCb.addEventListener('change', function() {
			f.block_proxy = proxyCb.checked;
			self.state.dirty = true;
			self.renderSummary();
		});

		var bootDelaySel = E('select', { 'class': 'cbi-input-select', 'style': 'width:auto;' }, [
			E('option', { value: '0', selected: f.boot_delay === '0' ? 'selected' : null }, '不延迟 (0秒)'),
			E('option', { value: '30', selected: f.boot_delay === '30' ? 'selected' : null }, '30 秒'),
			E('option', { value: '60', selected: f.boot_delay === '60' ? 'selected' : null }, '60 秒 (默认)'),
			E('option', { value: '120', selected: f.boot_delay === '120' ? 'selected' : null }, '120 秒'),
			E('option', { value: '180', selected: f.boot_delay === '180' ? 'selected' : null }, '180 秒')
		]);
		bootDelaySel.addEventListener('change', function() {
			f.boot_delay = bootDelaySel.value;
			self.state.dirty = true;
			self.renderSummary();
		});

		var syncIntSel = E('select', { 'class': 'cbi-input-select', 'style': 'width:auto;' }, [
			E('option', { value: '1800', selected: f.sync_interval === '1800' ? 'selected' : null }, '30 分钟'),
			E('option', { value: '3600', selected: f.sync_interval === '3600' ? 'selected' : null }, '60 分钟 (默认)'),
			E('option', { value: '10800', selected: f.sync_interval === '10800' ? 'selected' : null }, '3 小时'),
			E('option', { value: '21600', selected: f.sync_interval === '21600' ? 'selected' : null }, '6 小时')
		]);
		syncIntSel.addEventListener('change', function() {
			f.sync_interval = syncIntSel.value;
			self.state.dirty = true;
			self.renderSummary();
		});

		var pills = [
			E('span', { 'class': 'ng-pill' }, '路由时间: ' + (d.now_text || '--') + ' ' + dowName),
			E('span', { 'class': 'ng-pill' }, '防火墙: ' + (d.fw_mode || 'fw3 (iptables)')),
			E('span', { 'class': 'ng-pill' }, 'LAN: ' + (d.lan_dev || 'br-lan') + (d.lan_cidr ? ' (' + d.lan_cidr + ')' : '')),
			E('span', { 'class': 'ng-pill' }, '在线设备: ' + String(d.online_count || 0)),
			E('span', { 'class': 'ng-pill' }, '当前断网: ' + String(d.blocked_count || 0))
		];
		if (this.state.dirty) {
			pills.push(E('span', { 'class': 'ng-pill ng-pill-dirty' }, '设置已修改，请点页面底部「保存并应用」'));
		}

		box.innerHTML = '';
		box.appendChild(E('div', { 'class': 'ng-stats-row' }, [
			E('div', { 'class': 'ng-pills' }, pills)
		]));

		box.appendChild(E('div', { 'class': 'ng-switches' }, [
			E('label', { 'class': 'ng-switch-item' }, [enabledCb, E('span', {}, '启用上网时间控制')]),
			E('label', { 'class': 'ng-switch-item' }, [proxyCb, E('span', {}, '兼容 Redirect 端口转发代理拦截（OpenClash TUN 模式无需开启）')]),
			E('label', { 'class': 'ng-switch-item' }, [E('span', {}, '开机延迟启动：'), bootDelaySel]),
			E('label', { 'class': 'ng-switch-item' }, [E('span', {}, '后台兜底巡检：'), syncIntSel])
		]));
	},

	getSelectedList: function() {
		var out = [];
		var devs = (this.state.data && this.state.data.devices) ? this.state.data.devices : [];
		for (var i = 0; i < devs.length; i++) {
			var dev = devs[i];
			if (!dev.protected && this.state.selectedKeys[dev.key])
				out.push(dev);
		}
		return out;
	},

	renderToolbar: function() {
		var self = this;
		var box = this.rootEl.querySelector('#ng-toolbar');
		var f = this.state.form;
		var selected = this.getSelectedList();

		var searchInput = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'placeholder': '搜索主机名 / IP / MAC...',
			'value': this.state.search,
			'style': 'width: 200px;'
		});
		searchInput.addEventListener('input', function() {
			self.state.search = searchInput.value || '';
			self.renderTable();
		});

		var onlineCb = E('input', {
			type: 'checkbox',
			checked: f.only_online ? 'checked' : null
		});
		onlineCb.addEventListener('change', function() {
			f.only_online = onlineCb.checked;
			self.state.dirty = true;
			self.renderSummary();
			self.renderTable();
		});

		var refreshSel = E('select', { 'class': 'cbi-input-select', 'style': 'width:auto;' }, [
			E('option', { value: '0', selected: f.web_refresh === '0' ? 'selected' : null }, '关闭自动刷新 (默认)'),
			E('option', { value: '60', selected: f.web_refresh === '60' ? 'selected' : null }, '60 秒刷新'),
			E('option', { value: '300', selected: f.web_refresh === '300' ? 'selected' : null }, '5 分钟刷新'),
			E('option', { value: '3600', selected: f.web_refresh === '3600' ? 'selected' : null }, '60 分钟刷新')
		]);
		refreshSel.addEventListener('change', function() {
			f.web_refresh = refreshSel.value;
			self.state.dirty = true;
			self.renderSummary();
		});

		var addBtn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-add ng-btn-xs',
			'click': function() { self.openAddDeviceModal(); }
		}, '+ 添加设备');

		var batchBtn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action ng-btn-xs',
			'disabled': selected.length === 0 ? 'disabled' : null,
			'click': function() {
				self.openBatchModal(self.getSelectedList());
			}
		}, '批量定时控制 (' + String(selected.length) + ')');

		var refreshBtn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-neutral ng-btn-xs',
			'click': function() { self.reloadData(false); }
		}, '刷新列表');

		var resetBtn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-reset ng-btn-xs',
			'click': function() {
				callResetTraffic('all').then(function(res) {
					if (checkRpcResult(res)) {
						showToast('已清零全部设备累计流量');
						self.reloadData(false);
					}
				});
			}
		}, '清零流量');

		box.innerHTML = '';
		box.appendChild(E('div', { 'class': 'ng-toolbar-group' }, [
			searchInput,
			E('label', { 'class': 'ng-switch-item' }, [onlineCb, E('span', {}, '仅显示上线设备')]),
			E('label', { 'class': 'ng-switch-item' }, [E('span', {}, '网页刷新：'), refreshSel])
		]));
		box.appendChild(E('div', { 'class': 'ng-toolbar-group' }, [
			addBtn,
			batchBtn,
			refreshBtn,
			resetBtn
		]));
	},

	filteredDevices: function() {
		var raw = (this.state.data && this.state.data.devices) ? this.state.data.devices : [];
		var kw = String(this.state.search || '').trim().toLowerCase();
		var onlyOnline = Boolean(this.state.form.only_online);
		var out = [];
		for (var i = 0; i < raw.length; i++) {
			var dev = raw[i];
			if (onlyOnline && !dev.online && !dev.manual)
				continue;
			if (kw) {
				var hay = [dev.hostname || '', dev.mac || '', dev.ip || '', dev.rule_summary || ''].join(' ').toLowerCase();
				if (hay.indexOf(kw) === -1)
					continue;
			}
			out.push(dev);
		}
		out.sort(function(a, b) {
			if (a.online !== b.online) return a.online ? -1 : 1;
			var na = ipToNum(a.ip);
			var nb = ipToNum(b.ip);
			if (na !== nb) return na - nb;
			return String(a.key).localeCompare(String(b.key));
		});
		return out;
	},

	renderTable: function() {
		var self = this;
		var box = this.rootEl.querySelector('#ng-table-box');
		var list = this.filteredDevices();

		var selectableCount = 0;
		var checkedCount = 0;
		for (var i = 0; i < list.length; i++) {
			if (!list[i].protected) {
				selectableCount++;
				if (this.state.selectedKeys[list[i].key]) checkedCount++;
			}
		}

		var selectAllCb = E('input', {
			type: 'checkbox',
			checked: (selectableCount > 0 && checkedCount === selectableCount) ? 'checked' : null,
			disabled: selectableCount === 0 ? 'disabled' : null
		});
		selectAllCb.addEventListener('change', function() {
			for (var j = 0; j < list.length; j++) {
				if (!list[j].protected) {
					if (selectAllCb.checked) self.state.selectedKeys[list[j].key] = true;
					else delete self.state.selectedKeys[list[j].key];
				}
			}
			self.renderToolbar();
			self.renderTable();
		});

		var tbody = E('tbody', {});
		if (list.length === 0) {
			tbody.appendChild(E('tr', {}, [
				E('td', { 'colspan': '7', 'class': 'ng-empty' }, '当前条件下没有可显示的设备（可点「+ 添加设备」或取消勾选「仅显示上线设备」）')
			]));
		} else {
			for (var k = 0; k < list.length; k++) {
				tbody.appendChild(this.renderDeviceRow(list[k]));
			}
		}

		var table = E('table', { 'class': 'ng-table' }, [
			E('thead', {}, [
				E('tr', {}, [
					E('th', { 'style': 'width:32px;' }, [selectAllCb]),
					E('th', {}, '主机名'),
					E('th', {}, 'MAC 地址'),
					E('th', {}, 'IPv4 地址'),
					E('th', {}, '流量情况（实时 / 累计）'),
					E('th', {}, '状态与定时规则'),
					E('th', {}, '操作')
				])
			]),
			tbody
		]);

		box.innerHTML = '';
		box.appendChild(table);
	},

	renderDeviceRow: function(dev) {
		var self = this;
		var rowCb = E('input', {
			type: 'checkbox',
			checked: (!dev.protected && this.state.selectedKeys[dev.key]) ? 'checked' : null,
			disabled: dev.protected ? 'disabled' : null
		});
		rowCb.addEventListener('change', function() {
			if (rowCb.checked) self.state.selectedKeys[dev.key] = true;
			else delete self.state.selectedKeys[dev.key];
			self.renderToolbar();
			self.renderTable();
		});

		var displayName = dev.hostname ? dev.hostname : '未知设备';
		var editNameBtn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-neutral ng-btn-xs',
			'style': 'margin-left:6px; padding:1px 5px; font-size:11px;',
			'title': '修改设备备注名',
			'click': function() { self.openRenameModal(dev); }
		}, '备注');

		var nameLine = [
			E('span', { 'class': 'ng-dot ' + (dev.online ? 'ng-dot-on' : 'ng-dot-off'), 'title': dev.online ? '在线' : '离线' }),
			E('strong', {}, displayName)
		];
		if (dev.manual)
			nameLine.push(E('span', { 'class': 'ng-tag-manual' }, '手动'));
		nameLine.push(editNameBtn);

		var st = statusInfo(dev);

		var opsChildren = [];
		if (!dev.protected) {
			opsChildren.push(E('button', {
				'type': 'button',
				'class': 'btn cbi-button cbi-button-action ng-btn-xs',
				'click': function() { self.openDeviceRuleModal(dev); }
			}, '定时控制' + (dev.rule_count > 0 ? ' (' + String(dev.rule_count) + ')' : '')));

			var ovrSel = E('select', { 'class': 'ng-select-sm' }, [
				E('option', { value: 'auto', selected: dev.override === 'auto' ? 'selected' : null }, '按定时规则'),
				E('option', { value: 'force_block', selected: dev.override === 'force_block' ? 'selected' : null }, '立即断网'),
				E('option', { value: 'force_allow', selected: dev.override === 'force_allow' ? 'selected' : null }, '临时放行')
			]);
			ovrSel.addEventListener('change', function() {
				callSetDevice(dev.key, dev.custom_name || '', ovrSel.value).then(function(res) {
					if (checkRpcResult(res)) {
						showToast('已更新设备控制策略');
						self.reloadData(false);
					}
				});
			});
			opsChildren.push(ovrSel);

			if (dev.manual || (!dev.online && (dev.rule_count > 0 || dev.custom_name || dev.override !== 'auto'))) {
				opsChildren.push(E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-remove ng-btn-xs',
					'title': '移除该设备记录及其规则',
					'click': function() {
						callDeleteDevice(dev.key).then(function(res) {
							if (checkRpcResult(res)) {
								delete self.state.selectedKeys[dev.key];
								showToast('已移除设备记录与关联规则');
								self.reloadData(false);
							}
						});
					}
				}, '移除'));
			}
		} else {
			opsChildren.push(E('span', { 'class': 'ng-sub' }, '禁止封锁路由或网关'));
		}

		return E('tr', {}, [
			E('td', {}, [rowCb]),
			E('td', {}, [
				E('div', {}, nameLine),
				dev.custom_name ? E('div', { 'class': 'ng-sub' }, '已自定义备注') : E('span', {})
			]),
			E('td', { 'class': 'ng-mono' }, dev.mac ? String(dev.mac).toUpperCase() : '待上线识别'),
			E('td', { 'class': 'ng-mono' }, dev.ip || '未分配'),
			E('td', {}, [
				E('div', { 'class': 'ng-mono' }, '↑ ' + formatRate(dev.tx_rate) + '  ↓ ' + formatRate(dev.rx_rate)),
				E('div', { 'class': 'ng-sub ng-mono' }, '累计 ↑ ' + formatBytes(dev.tx_bytes) + ' / ↓ ' + formatBytes(dev.rx_bytes))
			]),
			E('td', {}, [
				E('div', {}, [E('span', { 'class': 'ng-badge ' + st.cls }, st.text)]),
				E('div', { 'class': 'ng-sub' }, dev.rule_summary ? dev.rule_summary : '未设置定时规则')
			]),
			E('td', {}, [E('div', { 'class': 'ng-ops' }, opsChildren)])
		]);
	},

	openAddDeviceModal: function() {
		var self = this;
		this.state.modalOpen = true;
		var nameInput = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'placeholder': '例如：孩子平板（选填）'
		});
		var macInput = E('input', {
			'type': 'text',
			'class': 'cbi-input-text ng-mono',
			'placeholder': '例如：AA:BB:CC:DD:EE:FF（与 IP 二选一或都填）'
		});
		var ipInput = E('input', {
			'type': 'text',
			'class': 'cbi-input-text ng-mono',
			'placeholder': '例如：192.168.31.115（与 MAC 二选一或都填）'
		});

		ui.showModal('手动添加控制设备', [
			E('div', { 'class': 'ng-sub' }, '添加后设备立即显示在列表中，可设置定时断网与控制策略；设备上线后会自动合并关联。'),
			E('div', { 'class': 'ng-form-grid' }, [
				E('span', {}, '主机名 / 备注'), nameInput,
				E('span', {}, 'MAC 地址'), macInput,
				E('span', {}, 'IPv4 地址'), ipInput
			]),
			E('div', { 'style': 'margin-top: 14px; display:flex; gap:8px; justify-content:flex-end;' }, [
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button',
					'click': function() {
						self.state.modalOpen = false;
						ui.hideModal();
					}
				}, '取消'),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-save',
					'click': function() {
						var nm = nameInput.value.trim();
						var mc = macInput.value.trim();
						var ip = ipInput.value.trim();
						if (!mc && !ip) {
							showToast('请至少填写 MAC 地址或 IPv4 地址', 'error');
							return;
						}
						callAddDevice(nm, mc, ip).then(function(res) {
							if (checkRpcResult(res)) {
								self.state.modalOpen = false;
								ui.hideModal();
								showToast('已添加设备到列表');
								self.reloadData(false);
							}
						});
					}
				}, '添加并保存')
			])
		]);
	},

	openRenameModal: function(dev) {
		var self = this;
		this.state.modalOpen = true;
		var input = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'value': dev.custom_name || dev.hostname || '',
			'placeholder': '留空则恢复自动识别的主机名',
			'style': 'width: 100%;'
		});

		ui.showModal('设置设备备注名', [
			E('p', {}, '设备标识: ' + (dev.mac ? String(dev.mac).toUpperCase() : dev.key) + (dev.ip ? ' (' + dev.ip + ')' : '')),
			input,
			E('div', { 'class': 'right', 'style': 'margin-top: 14px; display:flex; gap:8px; justify-content:flex-end;' }, [
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button',
					'click': function() {
						self.state.modalOpen = false;
						ui.hideModal();
					}
				}, '取消'),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-save',
					'click': function() {
						callSetDevice(dev.key, input.value.trim(), dev.override || 'auto').then(function(res) {
							self.state.modalOpen = false;
							ui.hideModal();
							if (checkRpcResult(res)) self.reloadData(false);
						});
					}
				}, '保存')
			])
		]);
	},

	buildRuleEditor: function(defaultVals) {
		var d = defaultVals || {};
		var modeSel = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { value: 'block', selected: d.mode !== 'allow' ? 'selected' : null }, '断网时段（到点断网，结束自动恢复）'),
			E('option', { value: 'allow', selected: d.mode === 'allow' ? 'selected' : null }, '允许时段（仅在此时段内可联网）')
		]);

		var selectedDays = {};
		var dayParts = String(d.days || '1 2 3 4 5 6 7').trim().split(/\s+/);
		for (var i = 0; i < dayParts.length; i++) selectedDays[Number(dayParts[i])] = true;

		var dayCbs = [];
		var dayChips = [];
		for (var wd = 1; wd <= 7; wd++) {
			var cb = E('input', { type: 'checkbox', value: String(wd), checked: selectedDays[wd] ? 'checked' : null });
			dayCbs.push(cb);
			dayChips.push(E('label', { 'class': 'ng-day-chip' }, [cb, E('span', {}, WEEKDAY_NAMES[wd])]));
		}

		function setDayPreset(mask) {
			for (var x = 0; x < dayCbs.length; x++) {
				dayCbs[x].checked = mask.indexOf(Number(dayCbs[x].value)) !== -1;
			}
		}

		var startInput = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': d.start || '00:00' });
		var stopInput = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': d.stop || '08:00' });
		var noteInput = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': d.note || '', 'placeholder': '例如：夜间断网' });

		var container = E('div', { 'class': 'ng-form-grid' }, [
			E('span', {}, '控制模式'), modeSel,
			E('span', {}, '重复星期'), E('div', {}, [
				E('div', { 'style': 'display:flex; gap:6px; margin-bottom:4px;' }, [
					E('button', { 'type': 'button', 'class': 'btn cbi-button ng-btn-xs', 'click': function() { setDayPreset([1,2,3,4,5,6,7]); } }, '每天'),
					E('button', { 'type': 'button', 'class': 'btn cbi-button ng-btn-xs', 'click': function() { setDayPreset([1,2,3,4,5]); } }, '工作日'),
					E('button', { 'type': 'button', 'class': 'btn cbi-button ng-btn-xs', 'click': function() { setDayPreset([6,7]); } }, '周末')
				]),
				E('div', { 'class': 'ng-day-grid' }, dayChips)
			]),
			E('span', {}, '开始时间'), startInput,
			E('span', {}, '结束时间'), stopInput,
			E('span', {}, '规则备注'), noteInput
		]);

		return {
			el: container,
			getValues: function() {
				var picked = [];
				for (var x = 0; x < dayCbs.length; x++) {
					if (dayCbs[x].checked) picked.push(dayCbs[x].value);
				}
				return {
					mode: modeSel.value,
					days: picked.length ? picked.join(' ') : '1 2 3 4 5 6 7',
					start: startInput.value,
					stop: stopInput.value,
					note: noteInput.value.trim()
				};
			}
		};
	},

	openDeviceRuleModal: function(dev) {
		var self = this;
		this.state.modalOpen = true;
		var editingRuleId = '';
		var editor = this.buildRuleEditor({ mode: 'block', days: '1 2 3 4 5 6 7', start: '00:00', stop: '08:00', note: '' });
		var formTitle = E('h4', { 'style': 'margin: 12px 0 6px;' }, '新增定时规则');
		var formHolder = E('div', {}, [editor.el]);
		var rulesBox = E('div', {});

		function renderExistingRules(rules) {
			rulesBox.innerHTML = '';
			if (!rules || rules.length === 0) {
				rulesBox.appendChild(E('div', { 'class': 'ng-sub' }, '暂无规则，请在下方添加（例如 00:00 到 08:00 断网）。'));
				return;
			}
			for (var i = 0; i < rules.length; i++) {
				(function(rule) {
					var toggleCb = E('input', { type: 'checkbox', checked: rule.enabled ? 'checked' : null });
					toggleCb.addEventListener('change', function() {
						callToggleRule(rule.id, toggleCb.checked).then(function(res) {
							if (checkRpcResult(res)) refreshModalData();
						});
					});
					var tag = rule.mode === 'allow' ? '允许联网' : '定时断网';
					rulesBox.appendChild(E('div', { 'class': 'ng-rule-row' }, [
						E('label', { 'class': 'ng-switch-item' }, [
							toggleCb,
							E('span', {}, formatDaysText(rule.days) + '  ' + rule.start + ' - ' + rule.stop + '  [' + tag + ']' + (rule.note ? ' (' + rule.note + ')' : ''))
						]),
						E('div', { 'style': 'display:flex; gap:6px;' }, [
							E('button', {
								'type': 'button',
								'class': 'btn cbi-button ng-btn-xs',
								'click': function() {
									editingRuleId = rule.id;
									formTitle.textContent = '编辑规则 (' + rule.start + ' - ' + rule.stop + ')';
									editor = self.buildRuleEditor(rule);
									formHolder.innerHTML = '';
									formHolder.appendChild(editor.el);
								}
							}, '编辑'),
							E('button', {
								'type': 'button',
								'class': 'btn cbi-button cbi-button-remove ng-btn-xs',
								'click': function() {
									callDeleteRule(rule.id).then(function(res) {
										if (checkRpcResult(res)) refreshModalData();
									});
								}
							}, '删除')
						])
					]));
				})(rules[i]);
			}
		}

		function refreshModalData() {
			callGetStatus().then(function(data) {
				if (!data || !data.devices) return;
				self.state.data = data;
				self.refreshUI();
				for (var i = 0; i < data.devices.length; i++) {
					if (data.devices[i].key === dev.key) {
						renderExistingRules(data.devices[i].rules || []);
						return;
					}
				}
				renderExistingRules([]);
			});
		}

		renderExistingRules(dev.rules || []);

		ui.showModal('定时联网控制 — ' + (dev.hostname || dev.mac || dev.ip), [
			E('div', { 'class': 'ng-sub', 'style': 'margin-bottom:8px;' }, 'MAC: ' + (dev.mac ? String(dev.mac).toUpperCase() : '待上线识别') + (dev.ip ? '  |  IPv4: ' + dev.ip : '')),
			E('h4', { 'style': 'margin: 6px 0;' }, '已配置规则'),
			rulesBox,
			formTitle,
			formHolder,
			E('div', { 'class': 'ng-sub', 'style': 'margin-top:8px;' }, '支持跨零点时段（如 23:00 至 07:00）。到达结束时间后会自动恢复联网。'),
			E('div', { 'style': 'margin-top: 14px; display:flex; gap:8px; justify-content:flex-end;' }, [
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button',
					'click': function() {
						self.state.modalOpen = false;
						ui.hideModal();
					}
				}, '关闭'),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-save',
					'click': function() {
						var v = editor.getValues();
						callSaveRule(editingRuleId, dev.key, true, v.mode, v.days, v.start, v.stop, v.note, dev.hostname || '').then(function(res) {
							if (checkRpcResult(res)) {
								showToast(editingRuleId ? '规则已更新并生效' : '规则已添加并生效');
								editingRuleId = '';
								formTitle.textContent = '新增定时规则';
								editor = self.buildRuleEditor({ mode: 'block', days: '1 2 3 4 5 6 7', start: '00:00', stop: '08:00', note: '' });
								formHolder.innerHTML = '';
								formHolder.appendChild(editor.el);
								refreshModalData();
							}
						});
					}
				}, '保存并应用')
			])
		]);
	},

	openBatchModal: function(devices) {
		var self = this;
		if (!devices || devices.length === 0) return;
		this.state.modalOpen = true;
		var editor = this.buildRuleEditor({ mode: 'block', days: '1 2 3 4 5 6 7', start: '00:00', stop: '08:00', note: '批量定时' });
		var names = [];
		var keys = [];
		for (var i = 0; i < devices.length; i++) {
			names.push((devices[i].hostname || '未知设备') + ' (' + (devices[i].ip || devices[i].mac || devices[i].key) + ')');
			keys.push(devices[i].key);
		}

		ui.showModal('批量设置定时联网控制 (' + String(devices.length) + ' 台设备)', [
			E('div', { 'class': 'ng-sub', 'style': 'margin-bottom:8px; max-height:90px; overflow-y:auto;' }, names.join('、')),
			editor.el,
			E('div', { 'style': 'margin-top: 14px; display:flex; gap:8px; justify-content:flex-end;' }, [
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button',
					'click': function() {
						self.state.modalOpen = false;
						ui.hideModal();
					}
				}, '取消'),
				E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-save',
					'click': function() {
						var v = editor.getValues();
						callBatchRule(keys, true, v.mode, v.days, v.start, v.stop, v.note).then(function(res) {
							self.state.modalOpen = false;
							ui.hideModal();
							if (checkRpcResult(res)) {
								showToast('已为 ' + String(keys.length) + ' 台设备添加定时规则');
								self.state.selectedKeys = {};
								self.reloadData(false);
							}
						});
					}
				}, '批量添加并应用')
			])
		]);
	}
});
