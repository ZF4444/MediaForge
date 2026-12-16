import { apiJson } from '../services/http.js';
import { applyStoredTheme } from '../shared/theme-bootstrap.js';
import { createIcons } from 'lucide/dist/esm/lucide.mjs';
import Check from 'lucide/dist/esm/icons/check.mjs';
import PlugZap from 'lucide/dist/esm/icons/plug-zap.mjs';
import Box from 'lucide/dist/esm/icons/box.mjs';
import Plus from 'lucide/dist/esm/icons/plus.mjs';
import RefreshCw from 'lucide/dist/esm/icons/refresh-cw.mjs';

applyStoredTheme();

(() => {
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const state = {connections: [], models: [], resources: [], modelSurfaces: [], schemas: {image:{fields:[]}, video:{fields:[]}}, selected: {type: 'connection', index: 0}, tab: 'connections', version: 0};
  const status = (text, error = false) => { $('status').textContent = text || ''; $('status').classList.toggle('error', error); };
  // 配置保存后通知画布等页面：画布按模型缓存了参数 schema，只有收到 providers-changed 才会清缓存并重新拉取。
  function broadcastProvidersChanged() {
    const message = {type: 'providers-changed', updated_at: Date.now()};
    try { const channel = new BroadcastChannel('studio-api'); channel.postMessage(message); channel.close(); } catch (e) {}
    try { window.parent?.postMessage(message, '*'); } catch (e) {}
  }
  const selectedItem = () => state.selected.type === 'connection' ? state.connections[state.selected.index] : state.selected.type === 'model' ? state.models[state.selected.index] : state.resources[state.selected.index];
  const options = (selected, values) => values.map(item => `<option value="${esc(item)}"${String(selected) === String(item) ? ' selected' : ''}>${esc(item)}</option>`).join('');
  function modelSurfaces(item) {
    return state.modelSurfaces.filter(surface => surface.kinds.includes(item.kind));
  }
  function surfaceEnabled(item, surface) {
    const value = item.settings?.enabled_surfaces?.[surface.id];
    return typeof value === 'boolean' ? value : surface.inherit_enabled && item.enabled !== false;
  }
  function renderModelAvailability(item) {
    const switches = modelSurfaces(item).map(surface => `<label class="check"><input type="checkbox" data-model-surface="${esc(surface.id)}" ${surfaceEnabled(item, surface) ? 'checked' : ''}> ${esc(surface.label)}</label>`).join('');
    return `<fieldset class="model-availability"><legend>模型可用范围</legend>${switches}<label class="check"><input type="checkbox" data-model-other ${item.enabled !== false ? 'checked' : ''}> 其他入口</label></fieldset>`;
  }
  function updateModelAvailability(input) {
    const item = selectedItem();
    if (!item || state.selected.type !== 'model') return;
    item.settings = item.settings || {};
    const switches = {...item.settings.enabled_surfaces};
    if (input.hasAttribute('data-model-other')) {
      for (const surface of modelSurfaces(item)) switches[surface.id] = surfaceEnabled(item, surface);
      item.enabled = input.checked;
    } else {
      switches[input.dataset.modelSurface] = input.checked;
    }
    item.settings.enabled_surfaces = switches;
  }
  function renderNav() {
    $('connections').innerHTML = state.connections.map((item, i) => `<button class="nav-item ${state.selected.type === 'connection' && state.selected.index === i ? 'active' : ''}" data-select="connection" data-index="${i}"><span class="dot ${item.enabled === false ? 'off' : ''}"></span><span><b>${esc(item.name || item.id || '未命名连接')}</b><small>${esc(item.protocol || '')}</small></span></button>`).join('') || '<p class="empty">暂无连接</p>';
    $('models').innerHTML = state.models.map((item, i) => `<button class="nav-item ${state.selected.type === 'model' && state.selected.index === i ? 'active' : ''}" data-select="model" data-index="${i}"><span class="kind">${esc(item.kind || 'model').slice(0,1).toUpperCase()}</span><span><b>${esc(item.alias || item.upstream_model || '未命名模型')}</b><small>${esc(item.kind || '')}</small></span></button>`).join('') || '<p class="empty">暂无模型</p>';
    $('connections-count').textContent = state.connections.length;
    $('models-count').textContent = state.models.length;
  }
  function renderEditor() {
    const item = selectedItem();
    if (!item) { $('editor').innerHTML = '<div class="empty-state">选择或新建一个配置项</div>'; return; }
    if (state.selected.type === 'connection') $('editor').innerHTML = `<div class="editor-title"><span>Connection</span><button class="danger" data-delete="connection">删除</button></div><label>ID<input data-field="id" value="${esc(item.id)}" ${item.id ? 'readonly' : ''}></label><label>名称<input data-field="name" value="${esc(item.name)}"></label><label>协议<select data-field="protocol">${options(item.protocol,['openai','gemini','omnilojo','runninghub','comfyui','volcengine'])}</select></label><label>Base URL<input data-field="base_url" value="${esc(item.base_url)}" placeholder="https://api.example.com/v1"></label><label class="check"><input type="checkbox" data-field="enabled" ${item.enabled !== false ? 'checked' : ''}> 启用</label><label>API Key<input type="password" data-secret="api_key" placeholder="留空保持原密钥"></label><div class="actions"><button data-action="test">测试连接</button><button data-action="discover">发现模型</button></div>`;
    else if (state.selected.type === 'model') { $('editor').innerHTML = `<div class="editor-title"><span>Model</span><button class="danger" data-delete="model">删除</button></div><label>模型 ID<input data-field="id" value="${esc(item.id)}" readonly></label><label>Connection<select data-field="connection_id">${options(item.connection_id,state.connections.map(c => c.id))}</select></label><label>类型<select data-field="kind">${options(item.kind,['chat','image','video'])}</select></label><label>上游模型<input data-field="upstream_model" value="${esc(item.upstream_model)}"></label><label>节点显示名称（Alias）<input data-field="alias" value="${esc(item.alias)}"></label><label>协议<select data-field="protocol">${options(item.protocol,['openai','gemini','omnilojo'])}</select></label>${renderModelAvailability(item)}${renderTokenPrices(item)}${renderParameterSchema(item)}`; }
    else $('editor').innerHTML = `<div class="editor-title"><span>${item.kind === 'runninghub_app' ? 'RunningHub App' : 'ComfyUI Workflow'}</span><button class="danger" data-delete="resource">删除</button></div><label>资源 ID<input data-field="id" value="${esc(item.id)}" readonly></label><label>Connection<select data-field="connection_id">${options(item.connection_id,state.connections.map(c => c.id))}</select></label><label>名称<input data-field="name" value="${esc(item.name)}"></label><label>类型<select data-field="kind">${options(item.kind,['runninghub_app','comfyui_workflow'])}</select></label><label class="check"><input type="checkbox" data-field="enabled" ${item.enabled !== false ? 'checked' : ''}> 启用工作流</label><label>资源配置 JSON<textarea data-settings rows="18" spellcheck="false">${esc(JSON.stringify(item.settings || {}, null, 2))}</textarea></label>`;
  }
  function renderTokenPrices(item) {
    const settings = item.settings || {};
    if (item.kind !== 'video') return `<div class="split"><label>文本输入 USD/百万 token<input type="number" min="0" step="0.0001" data-setting="text_input_per_million" value="${esc(settings.text_input_per_million ?? settings.input_per_million ?? '')}"></label><label>图片输入 USD/百万 token<input type="number" min="0" step="0.0001" data-setting="image_input_per_million" value="${esc(settings.image_input_per_million ?? '')}"></label><label>输出 USD/百万 token<input type="number" min="0" step="0.0001" data-setting="output_per_million" value="${esc(settings.output_per_million ?? '')}"></label></div>`;
    const prices = settings.video_token_prices || {};
    return `<section class="parameter-schema video-token-prices"><h3>视频 Token 单价</h3><p>USD / 百万 Token · 按分辨率与是否含输入视频计费。留空表示未配置，0 表示免费。</p><table><thead><tr><th scope="col">分辨率</th><th scope="col">不含输入视频</th><th scope="col">含输入视频</th></tr></thead><tbody>${['480p','720p','1080p','4k'].map(resolution => `<tr><th scope="row">${resolution.toUpperCase()}</th>${['without_video','with_video'].map(tier => `<td><input type="number" min="0" step="0.0001" aria-label="${resolution.toUpperCase()} ${tier === 'with_video' ? '含输入视频' : '不含输入视频'} USD/百万 Token" data-video-resolution="${resolution}" data-video-tier="${tier}" value="${esc(prices[resolution]?.[tier] ?? '')}"></td>`).join('')}</tr>`).join('')}</tbody></table></section>`;
  }
  function updateVideoPrice(target) {
    const item = selectedItem(); if (!item || item.kind !== 'video') return;
    const value = target.value.trim();
    if (value !== '' && (!Number.isFinite(Number(value)) || Number(value) < 0)) { status('视频 Token 单价必须为非负数值', true); return; }
    item.settings = item.settings || {};
    const prices = item.settings.video_token_prices ||= {};
    const row = prices[target.dataset.videoResolution] ||= {};
    if (value === '') delete row[target.dataset.videoTier];
    else row[target.dataset.videoTier] = Number(value);
    status('视频价格已更新，点击保存生效');
  }
  function schemaKind(item) { return item.kind === 'video' ? 'video' : item.kind === 'image' ? 'image' : ''; }
  function schemaScope(item, kind, create=false) {
    if (!kind) return null;
    item.settings = item.settings || {};
    const root = item.settings.parameter_schema && typeof item.settings.parameter_schema === 'object' ? item.settings.parameter_schema : (item.settings.parameter_schema = {});
    if (create && !root[kind]) root[kind] = {fields: []};
    return root[kind] || null;
  }
  function schemaFieldValue(field, preset) { return {...preset, ...(field || {})}; }
  function renderParameterSchema(item) {
    const kind = schemaKind(item), presets = state.schemas[kind]?.fields || [];
    if (!kind || !presets.length) return '';
    const scope = schemaScope(item, kind), overrides = scope?.fields || [];
    return `<section class="parameter-schema"><div class="parameter-schema-head"><div><h3>画布参数配置</h3><p>未启用覆盖的字段继续使用系统默认值。</p></div><div class="parameter-schema-actions"><button type="button" data-schema-action="validate">校验</button><button type="button" data-schema-action="import">导入 JSON</button><button type="button" data-schema-action="export">导出 JSON</button><button type="button" data-schema-action="reset">重置</button><input id="parameterSchemaImport" type="file" accept="application/json,.json" hidden></div></div><div class="schema-model-note">当前模型：${esc(item.upstream_model)} · ${kind === 'video' ? '视频生成参数' : '图片生成参数'}</div><div class="schema-field-list">${presets.filter(field => field.ui?.configurable !== false).map(preset => renderSchemaField(preset, overrides.find(field => field.id === preset.id))).join('')}</div></section>`;
  }
  function renderSchemaField(preset, override) {
    const value = schemaFieldValue(override, preset), enabled = Boolean(override), id = String(value.id), disabled = enabled ? '' : 'disabled';
    const hasOptions = Array.isArray(value.options) && value.options.length > 0, range = ['number','slider'].includes(value.type), bool = value.type === 'boolean';
    const input = bool ? `<select data-schema-field="default" data-schema-id="${esc(id)}" ${disabled}><option value="false" ${value.default === false ? 'selected' : ''}>关闭</option><option value="true" ${value.default === true ? 'selected' : ''}>开启</option></select>` : `<input data-schema-field="default" data-schema-id="${esc(id)}" type="${range ? 'number' : 'text'}" value="${esc(value.default ?? '')}" ${disabled}>`;
    return `<article class="schema-field-card ${enabled ? 'enabled' : ''}"><div class="schema-field-head"><label class="schema-enable"><input type="checkbox" data-schema-toggle="${esc(id)}" ${enabled ? 'checked' : ''}><span class="check-box"></span><strong>${esc(value.name || id)}</strong></label><span class="schema-inherit">${enabled ? '已覆盖' : '使用系统默认'}</span></div><div class="schema-field-grid"><label><span>字段 ID</span><input value="${esc(id)}" readonly></label><label><span>显示名称</span><input data-schema-field="name" data-schema-id="${esc(id)}" value="${esc(value.name || '')}" ${disabled}></label><label><span>类型</span><input value="${esc(value.type)}" readonly></label><label><span>默认值</span>${input}</label>${hasOptions ? `<label><span>可选值（逗号分隔）</span><input data-schema-field="options" data-schema-id="${esc(id)}" value="${esc(value.options.join(', '))}" ${disabled}></label><label class="schema-wide"><span>选项标签（逗号分隔）</span><input data-schema-field="option_labels" data-schema-id="${esc(id)}" value="${esc((value.option_labels || []).join(', '))}" ${disabled}></label>` : ''}${range ? `<label><span>最小值</span><input type="number" data-schema-field="min" data-schema-id="${esc(id)}" value="${esc(value.min ?? '')}" ${disabled}></label><label><span>最大值</span><input type="number" data-schema-field="max" data-schema-id="${esc(id)}" value="${esc(value.max ?? '')}" ${disabled}></label><label><span>步长</span><input type="number" data-schema-field="step" data-schema-id="${esc(id)}" value="${esc(value.step ?? '')}" ${disabled}></label>` : ''}</div></article>`;
  }
  function updateSchemaField(id, key, raw) {
    const item = selectedItem(), kind = schemaKind(item), scope = schemaScope(item, kind, true); if (!scope) return;
    let field = scope.fields.find(entry => entry.id === id); if (!field) { field = {id}; scope.fields.push(field); }
    const preset = state.schemas[kind].fields.find(entry => entry.id === id); if (key === 'options') field.options = String(raw).split(',').map(v => v.trim()).filter(Boolean).map(v => preset.type === 'number' ? Number(v) : v); else if (key === 'option_labels') field.option_labels = String(raw).split(',').map(v => v.trim()).filter(Boolean); else if (['min','max','step'].includes(key)) { if (raw === '') delete field[key]; else field[key] = Number(raw); } else if (key === 'default' && preset.type === 'number') field[key] = raw === '' ? '' : Number(raw); else if (key === 'default' && preset.type === 'boolean') field[key] = raw === 'true'; else field[key] = raw;
    status('参数 Schema 已更新，点击保存生效');
  }
  async function validateSchema() { const item = selectedItem(), kind = schemaKind(item), scope = schemaScope(item, kind); if (!scope) return; try { const d = await apiJson('/api/canvas/parameter-schema/validate', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({parameter_schema:{models:{[item.upstream_model]:{[kind]:scope}}}})}); item.settings.parameter_schema = d.parameter_schema.models[item.upstream_model]; renderEditor(); status('参数 Schema 校验通过'); } catch (e) { status(e.message, true); } }
  function resetSchema() { const item = selectedItem(), kind = schemaKind(item); if (!kind) return; if (item.settings?.parameter_schema) delete item.settings.parameter_schema[kind]; renderEditor(); status('参数覆盖已重置，点击保存生效'); }
  function exportSchema() { const item = selectedItem(), kind = schemaKind(item), scope = schemaScope(item, kind); if (!scope) return; const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([JSON.stringify(scope, null, 2)], {type:'application/json'})); link.download = `${item.id || 'model'}-${kind}-parameter-schema.json`; link.click(); URL.revokeObjectURL(link.href); }
  function importSchema(file) { const item = selectedItem(), kind = schemaKind(item); if (!file || !item || !kind) return; const reader = new FileReader(); reader.addEventListener('load', async () => { try { const parsed = JSON.parse(String(reader.result || '')); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.fields)) throw Error('JSON 必须包含 fields 数组'); const d = await apiJson('/api/canvas/parameter-schema/validate', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({parameter_schema:{models:{[item.upstream_model]:{[kind]:parsed}}}})}); item.settings = item.settings || {}; item.settings.parameter_schema = d.parameter_schema.models[item.upstream_model]; renderEditor(); status('参数 Schema 已导入，点击保存生效'); } catch (e) { status(`导入失败：${e.message}`, true); } }, {once:true}); reader.readAsText(file); }
  function render() { renderNav(); renderEditor(); createIcons({icons:{Check,PlugZap,Box,Plus,RefreshCw}, attrs:{'stroke-width':1.8}}); }
  function setTab(tab) {
    state.tab = tab;
    const type = tab === 'models' ? 'model' : 'connection';
    if (state.selected.type !== type || !selectedItem()) state.selected = {type, index: 0};
    document.querySelectorAll('[data-tab]').forEach(el => { const active = el.dataset.tab === tab; el.classList.toggle('active', active); el.setAttribute('aria-selected', active ? 'true' : 'false'); });
    $('connections').hidden = tab !== 'connections'; $('models').hidden = tab !== 'models';
    $('add-connection').hidden = tab !== 'connections'; $('add-model').hidden = tab !== 'models';
    $('list-title').textContent = tab === 'models' ? 'Models' : 'Connections'; $('list-subtitle').textContent = tab === 'models' ? '可用模型' : '服务连接';
    render();
  }
  async function load() { status('加载中…'); try { const [d, schemaData] = await Promise.all([apiJson('/api/ai/configuration'), apiJson('/api/canvas/parameter-schema/definitions')]); state.connections = d.connections || []; state.models = d.models || []; state.modelSurfaces = d.model_surfaces || []; state.resources = d.resources || []; state.schemas = schemaData.schemas || state.schemas; state.version = d.version || 0; if (!selectedItem()) state.selected = {type: state.tab === 'models' ? 'model' : 'connection', index: 0}; render(); status(`已加载 ${state.connections.length} 个连接、${state.models.length} 个模型`); } catch (e) { status(e.message, true); } }
  function updateField(target) { const item = selectedItem(); if (!item) return; if (target.dataset.field) item[target.dataset.field] = target.type === 'checkbox' ? target.checked : target.value; if (target.dataset.secret) item[target.dataset.secret] = target.value; if (target.dataset.setting) { item.settings = item.settings || {}; item.settings[target.dataset.setting] = Number(target.value) || 0; } }
  async function save() { try { if (![...document.querySelectorAll('[data-video-resolution]')].every(el => el.checkValidity())) throw Error('请填写有效的非负视频 Token 单价'); document.querySelectorAll('[data-schema]').forEach(el => { const item = selectedItem(); item.settings = item.settings || {}; item.settings.parameter_schema = JSON.parse(el.value || '{}'); }); document.querySelectorAll('[data-settings]').forEach(el => { selectedItem().settings = JSON.parse(el.value || '{}'); }); await apiJson('/api/ai/configuration', {method:'PUT', headers:{'Content-Type':'application/json','If-Match':String(state.version)}, body:JSON.stringify({connections:state.connections,models:state.models,resources:state.resources,version:state.version})}); broadcastProvidersChanged(); status('保存完成'); await load(); } catch (e) { status(e.message, true); } }
  async function action(name) { const item = selectedItem(); if (!item) return; if (name === 'test' || name === 'discover') { status(name === 'test' ? '测试中…' : '发现模型中…'); try { const d = await apiJson(`/api/ai/connections/${encodeURIComponent(item.id)}/${name}`, {allowErrorResponse:true}); if (d.ok === false) return status(d.detail || d.message || '操作失败', true); if (name === 'discover') { const existing = new Set(state.models.filter(m => m.connection_id === item.id).map(m => m.upstream_model)); for (const model of [...(d.chat_models || []).map(x => ['chat',x]), ...(d.image_models || []).map(x => ['image',x]), ...(d.video_models || []).map(x => ['video',x])]) if (!existing.has(model[1])) state.models.push({id:`${item.id}:${model[0]}:${encodeURIComponent(model[1])}`,connection_id:item.id,kind:model[0],upstream_model:model[1],protocol:item.protocol,alias:model[1],enabled:true,capabilities:[],settings:{}}); render(); } status('操作完成'); } catch (e) { status(e.message, true); } } else if (name === 'validate-schema') { try { const schema = JSON.parse(document.querySelector('[data-schema]').value || '{}'); await apiJson('/api/canvas/parameter-schema/validate', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({parameter_schema:{models:{[item.upstream_model]:schema}}})}); status('Schema 校验通过'); } catch (e) { status(e.message, true); } } }
  document.addEventListener('click', e => { const n=e.target.closest('[data-select]'); if(n){state.selected={type:n.dataset.select,index:Number(n.dataset.index)};render();return;} const a=e.target.closest('[data-action]'); if(a){action(a.dataset.action);return;} const del=e.target.closest('[data-delete]'); if(del){const key=del.dataset.delete+'s'; state[key].splice(state.selected.index,1); state.selected={type:state.tab === 'models' ? 'model' : 'connection',index:0}; render();} });
  document.addEventListener('input', e => { if (e.target.matches('[data-video-resolution]')) updateVideoPrice(e.target); if (e.target.matches('[data-field],[data-secret],[data-setting]')) updateField(e.target); if (e.target.matches('[data-schema-field]')) updateSchemaField(e.target.dataset.schemaId, e.target.dataset.schemaField, e.target.value); }); document.addEventListener('change', e => { if (e.target.matches('[data-field]')) { updateField(e.target); if (e.target.dataset.field === 'kind') render(); } if (e.target.matches('[data-schema-field]')) { updateSchemaField(e.target.dataset.schemaId, e.target.dataset.schemaField, e.target.value); renderEditor(); } });
  document.addEventListener('click', e => { const toggle = e.target.closest('[data-schema-toggle]'); if (toggle) { const item = selectedItem(), kind = schemaKind(item), scope = schemaScope(item, kind, true); if (!scope) return; const id = toggle.dataset.schemaToggle, index = scope.fields.findIndex(field => field.id === id); if (toggle.checked && index < 0) scope.fields.push({id}); if (!toggle.checked && index >= 0) scope.fields.splice(index, 1); renderEditor(); status('参数 Schema 已更新，点击保存生效'); return; } const schemaAction = e.target.closest('[data-schema-action]'); if (schemaAction) { const action = schemaAction.dataset.schemaAction; if (action === 'validate') validateSchema(); else if (action === 'reset') resetSchema(); else if (action === 'export') exportSchema(); else if (action === 'import') $('parameterSchemaImport')?.click(); } });
  document.addEventListener('change', e => { if (e.target.matches('[data-model-surface],[data-model-other]')) updateModelAvailability(e.target); if (e.target.id === 'parameterSchemaImport') importSchema(e.target.files?.[0]); });
  document.querySelectorAll('[data-tab]').forEach(el => el.addEventListener('click', () => setTab(el.dataset.tab)));
  document.querySelectorAll('[data-tab]').forEach(el => el.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('[data-tab]')];
    const next = tabs[(tabs.indexOf(el) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    setTab(next.dataset.tab); next.focus();
  }));
  $('save').addEventListener('click', save); $('refresh').addEventListener('click', load); $('add-connection').addEventListener('click',()=>{state.connections.push({id:`connection-${Date.now()}`,protocol:'openai',name:'新连接',base_url:'',enabled:true,settings:{}});state.selected={type:'connection',index:state.connections.length-1};render();}); $('add-model').addEventListener('click',()=>{state.models.push({id:`model-${Date.now()}`,connection_id:state.connections[0]?.id||'',kind:'chat',upstream_model:'',protocol:'openai',alias:'',enabled:true,capabilities:[],settings:{}});state.selected={type:'model',index:state.models.length-1};render();}); setTab('connections'); load();
})();
