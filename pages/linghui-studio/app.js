import { createImageViewer } from "./image-viewer.js?v=3.14.0";
import { capturePresetDrafts, createPresetDialog, handlePresetChannelPickerEvent, normalizePresetGenerationOptions, presetChannelIds, presetChannelPicker, presetGenerationFields, selectedPresetChannels, sortedPresetEntries } from "./preset-editor.js?v=3.19.9";

const bridge = window.AstrBotPluginPage || {
  ready: async () => ({}),
  apiGet: async (endpoint, params = {}) => {
    const query = new URLSearchParams(params || {}).toString();
    const response = await fetch(`/api/plug/astrbot_plugin_linghui_studio/${endpoint}${query ? `?${query}` : ""}`);
    return response.json();
  },
  apiPost: async (endpoint, body) => {
    const response = await fetch(`/api/plug/astrbot_plugin_linghui_studio/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  },
};

const state = {
  config: null,
  usage: { users: [], groups: [], daily_stats: {} },
  history: { records: [], pagination: { offset: 0, limit: 24, total: 0 }, summary: {}, view_summary: {}, favorite_only: false, mode: "text_to_image", filters: { group_id: "", user_id: "", options: {} } },
  historyFavoriteOnly: false,
  historyMode: "text_to_image",
  historyGroupId: "",
  historyUserId: "",
  historyCache: new Map(),
  generationPreviewCache: new Map(),
  generationPromptCache: new Map(),
  generationSourceCache: new Map(),
  generationSourcePreviewCache: new Map(),
  overviewRecent: [],
  overviewRecentLoadedAt: 0,
  tasks: { tasks: [], summary: {}, pagination: {} },
  taskStatus: "all",
  routeHealth: { channels: [] },
  studio: { slots: [], order: [] },
  studioSelections: new Set(),
  studioPreviewCache: new Map(),
  personaState: {},
  sessionOverrides: {},
  presetKeyword: "",
  presetSource: "all",
  presetSort: "grouped",
  activePresetReferences: "",
  presetReferenceBusy: false,
};

const THEME_STORAGE_KEY = "linghui-studio-theme";
const THEME_VALUES = new Set(["dark", "light", "alice", "terminal", "nebula"]);
const THEME_LABELS = new Map([
  ["dark", "深色"],
  ["light", "浅色"],
  ["alice", "爱丽丝"],
  ["terminal", "黑客终端"],
  ["nebula", "星云"],
]);
const HISTORY_PAGE_SIZE = 24;
const HISTORY_CACHE_TTL_MS = 30_000;
const PLUGIN_API_BASE = "/api/plug/astrbot_plugin_linghui_studio";
const GENERATION_PREVIEW_CONCURRENCY = 2;
const GENERATION_PREVIEW_CACHE_LIMIT = 48;
const GENERATION_PROMPT_CACHE_LIMIT = 60;
const GENERATION_SOURCE_CACHE_LIMIT = 60;
const GENERATION_SOURCE_PREVIEW_CACHE_LIMIT = 100;
const OVERVIEW_RECENT_CACHE_TTL_MS = 30_000;

let generationPreviewObserver = null;
let studioPreviewObserver = null;
let generationPreviewRenderToken = 0;
let generationPreviewQueue = [];
let generationPreviewActive = 0;

const titles = {
  overview: ["概览", "查看当前绘图服务状态和今日用量。"],
  history: ["文生图记录", "查看纯文生图的结果图、请求提示词与缓存保护状态。"],
  "image-to-image": ["图生图工作台", "查看每次图生图使用的实际输入原图、结果图、提示词和下载入口。"],
  favorites: ["收藏", "快速查看已收藏且不会自动清理的成功图片。"],
  tasks: ["任务中心", "查看进行中、失败、已取消和发送回执异常的持久化任务。"],
  channels: ["绘图渠道", "配置主渠道、模型和失败后的回退顺序。"],
  studio: ["图像工作台", "按身份、服装、姿势、场景等槽位组合参考图并真实试画。"],
  access: ["权限与额度", "把访问权限与无限次数名单分开管理。"],
  prompts: ["提示词与预设", "维护快捷预设，并选择可选的翻译和优化模型。"],
  persona: ["人设与参考图", "维护人设图片和每个预设的参考图集合。"],
  settings: ["运行设置", "管理命令、图片发送、任务策略与缓存。"],
};

const byId = (id) => document.getElementById(id);
const PRESET_SORT_KEY = "linghui-studio-preset-sort";
const PRESET_COLLECTION_KEY = "linghui-studio-preset-collection-open";
const PRESET_SORTS = new Set(["grouped", "name_asc", "name_desc"]);
try {
  const storedSort = window.localStorage.getItem(PRESET_SORT_KEY);
  if (PRESET_SORTS.has(storedSort)) state.presetSort = storedSort;
} catch { /* 使用默认排序 */ }
const presetCollection = byId("preset-collection");
try {
  if (window.localStorage.getItem(PRESET_COLLECTION_KEY) === "closed") presetCollection.open = false;
} catch { /* 使用页面默认展开状态 */ }
presetCollection?.addEventListener("toggle", () => {
  try { window.localStorage.setItem(PRESET_COLLECTION_KEY, presetCollection.open ? "open" : "closed"); } catch { /* 忽略存储不可用 */ }
});
const presetDialog = createPresetDialog({
  getPresets: () => { syncPresetDrafts(); return state.config?.presets || []; },
  getChannels: () => state.config?.channels || [],
  createPreset: (preset) => bridge.apiPost("preset_create", preset),
  uploadReferences,
  onReferenceUploadError: (message, isError) => showToast(message, isError),
  onCreated: (preset) => {
    syncPresetDrafts();
    state.config.presets.push(preset);
    state.presetKeyword = "";
    state.presetSource = "all";
    byId("preset-filter").value = "";
    renderPresets();
    byId("metric-presets").textContent = String(state.config.presets.length);
    showToast(`预设“${preset.name}”已保存`);
  },
});
const imageViewer = createImageViewer({
  loadImage: (id, sourceIndex, options) => options.kind === "reference"
    ? bridge.apiGet("reference_full_image", { preset: id, index: sourceIndex })
    : bridge.apiGet("generation_full_image", { id, source_index: sourceIndex }),
  downloadImage: (id, sourceIndex, options) => options.kind === "reference"
    ? downloadReferenceImage(id, sourceIndex)
    : sourceIndex > 0
    ? downloadGenerationSource(id, sourceIndex)
    : downloadGenerationImage(id),
});

function imageViewerButton(id, sourceIndex = 0) {
  return `<button type="button" class="image-viewer-trigger" data-image-viewer-id="${escapeHtml(id)}" data-image-viewer-source="${sourceIndex}" aria-label="查看${sourceIndex ? `输入原图 ${sourceIndex}` : "结果图"}大图" title="点击查看大图"><span aria-hidden="true">⤢ 查看大图</span></button>`;
}

const escapeHtml = (value) => String(value ?? "")
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;");

function storedTheme() {
  try {
    const theme = window.localStorage.getItem(THEME_STORAGE_KEY);
    return THEME_VALUES.has(theme) ? theme : "dark";
  } catch {
    return "dark";
  }
}

function currentTheme() {
  return THEME_VALUES.has(document.documentElement.dataset.theme)
    ? document.documentElement.dataset.theme
    : "dark";
}

function setTheme(theme, persist = true) {
  const nextTheme = THEME_VALUES.has(theme) ? theme : "dark";
  document.documentElement.dataset.theme = nextTheme;
  const selector = byId("theme-select");
  if (selector) selector.value = nextTheme;
  document.querySelectorAll("[data-theme-option]").forEach((button) => {
    const selected = button.dataset.themeOption === nextTheme;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const currentLabel = byId("current-theme-label");
  if (currentLabel) currentLabel.textContent = THEME_LABELS.get(nextTheme) || "深色";
  const currentSwatch = byId("current-theme-swatch");
  if (currentSwatch) currentSwatch.className = `theme-swatch ${nextTheme}`;
  if (persist) {
    try { window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme); } catch { /* Storage may be disabled. */ }
  }
}

function setThemeMenuOpen(open) {
  const menu = byId("theme-menu");
  const toggle = byId("theme-menu-toggle");
  if (!menu || !toggle) return;
  const nextOpen = Boolean(open);
  menu.hidden = !nextOpen;
  toggle.setAttribute("aria-expanded", String(nextOpen));
}

async function changeTheme(theme) {
  const nextTheme = THEME_VALUES.has(theme) ? theme : "dark";
  const previousTheme = currentTheme();
  if (nextTheme === previousTheme) {
    setThemeMenuOpen(false);
    return;
  }

  const selector = byId("theme-select");
  setTheme(nextTheme);
  setThemeMenuOpen(false);
  if (selector) selector.disabled = true;
  document.querySelectorAll("[data-theme-option]").forEach((button) => { button.disabled = true; });
  setSaveState("正在保存外观...");
  try {
    const response = await bridge.apiPost("dashboard_theme", { theme: nextTheme });
    if (!response?.success) throw new Error(response?.message || "主题保存失败");
    if (state.config) state.config.dashboard_theme = nextTheme;
    setSaveState("外观已保存");
  } catch (error) {
    setTheme(previousTheme);
    showToast(error.message || "主题保存失败", true);
    setSaveState("外观未保存");
  } finally {
    if (selector) selector.disabled = false;
    document.querySelectorAll("[data-theme-option]").forEach((button) => { button.disabled = false; });
  }
}

const DENSITY_STORAGE_KEY = "linghui-studio-density";
const DENSITY_VALUES = new Set(["comfortable", "compact"]);

function storedDensity() {
  try {
    const density = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    return DENSITY_VALUES.has(density) ? density : "comfortable";
  } catch {
    return "comfortable";
  }
}

function currentDensity() {
  return DENSITY_VALUES.has(document.documentElement.dataset.density)
    ? document.documentElement.dataset.density
    : "comfortable";
}

function setDensity(density, persist = true) {
  const nextDensity = DENSITY_VALUES.has(density) ? density : "comfortable";
  document.documentElement.dataset.density = nextDensity;
  const toggle = byId("density-toggle");
  if (toggle) {
    const compact = nextDensity === "compact";
    toggle.setAttribute("aria-pressed", String(compact));
    toggle.textContent = compact ? "宽松" : "紧凑";
    toggle.title = compact ? "切换回宽松密度，恢复图标与更大的间距" : "切换紧凑密度，隐藏标签图标以腾出更多纵向空间";
  }
  if (persist) {
    try { window.localStorage.setItem(DENSITY_STORAGE_KEY, nextDensity); } catch { /* 忽略隐私模式下的写入失败 */ }
  }
}

async function toggleDensity() {
  const previousDensity = currentDensity();
  const nextDensity = previousDensity === "compact" ? "comfortable" : "compact";
  const toggle = byId("density-toggle");
  setDensity(nextDensity);
  if (toggle) toggle.disabled = true;
  setSaveState("正在保存界面密度...");
  try {
    const response = await bridge.apiPost("dashboard_density", { density: nextDensity });
    if (!response?.success) throw new Error(response?.message || "界面密度保存失败");
    if (state.config) state.config.dashboard_density = nextDensity;
    setSaveState(nextDensity === "compact" ? "已切换到紧凑密度" : "已切换到宽松密度");
  } catch (error) {
    setDensity(previousDensity);
    showToast(error.message || "界面密度保存失败", true);
    setSaveState("界面密度未保存");
  } finally {
    if (toggle) toggle.disabled = false;
  }
}

function setTabBadge(tab, count) {
  const badge = byId(`badge-${tab}`);
  if (!badge) return;
  const total = Math.max(0, Number(count) || 0);
  badge.hidden = total <= 0;
  badge.title = total > 0 ? `${total} 条` : "";
}

function activeTaskCount() {
  const tasks = Array.isArray(state.tasks?.tasks) ? state.tasks.tasks : [];
  const fromSummary = Number(state.tasks?.summary?.active);
  if (Number.isFinite(fromSummary) && fromSummary > 0) return fromSummary;
  const activeStates = new Set(["queued", "running", "generated", "sending"]);
  return tasks.filter((task) => activeStates.has(String(task.status || ""))).length;
}

function updateStatusBar() {
  const config = state.config || {};
  const channels = Array.isArray(config.channels) ? config.channels : [];
  const summaryTarget = byId("status-summary");
  if (summaryTarget) {
    const online = channels.filter((item) => item.enabled).length;
    const dailyStats = state.usage?.daily_stats || {};
    const daily = dailyStats.users
      ? Object.values(dailyStats.users).reduce((sum, count) => sum + Number(count || 0), 0)
      : 0;
    const historySummary = state.history?.summary || {};
    const parts = [
      channels.length ? `渠道 ${online}/${channels.length} 在线` : "尚未配置绘图渠道",
      `今日出图 ${daily} 张`,
      `档案 ${Number(historySummary.total || 0)} 条`,
      `缓存 ${formatBytes(historySummary.size_bytes)}`,
    ];
    const running = activeTaskCount();
    if (running > 0) parts.push(`进行中 ${running} 个任务`);
    summaryTarget.textContent = parts.join(" · ");
  }
  const dispatchTarget = byId("status-dispatch");
  if (dispatchTarget) {
    if (!channels.length) {
      dispatchTarget.textContent = "调度 · 请配置绘图渠道";
    } else {
      const activeId = config.active_drawing_channel || "";
      const enabledChannels = channels.filter((item) => item.enabled).sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
      const active = enabledChannels.find((item) => item.id === activeId) || enabledChannels[0];
      if (!active) {
        dispatchTarget.textContent = "调度 · 无可用渠道";
      } else {
        const fallbacks = enabledChannels.filter((item) => item.id !== active.id && item.fallback_enabled).length;
        const model = active.models?.[0] || active.model || active.name || active.interface_mode || "未填模型";
        dispatchTarget.textContent = `调度 · ${active.id} / ${model} · 备用 ${fallbacks}`;
      }
    }
  }
  const versionTarget = byId("status-version");
  if (versionTarget) {
    versionTarget.textContent = `灵绘 · v${config.plugin_version || "3.12.0"}`;
  }
}

function bool(value) {
  return value === true || value === 1 || String(value).toLowerCase() === "true";
}

function value(id, fallback = "") {
  const element = byId(id);
  return element ? element.value : fallback;
}

function checked(id) {
  return Boolean(byId(id)?.checked);
}

function idsFromText(text) {
  return String(text || "").split(/[\s,;，；]+/).map((item) => item.trim()).filter(Boolean);
}

function linesFromText(text) {
  return String(text || "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
}

function showToast(message, error = false) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  const visibleFor = message && String(message).length > 40 ? 6400 : 3200;
  showToast.timer = setTimeout(() => toast.classList.remove("show"), visibleFor);
}

let settleConfirmation = null;

function confirmAction({ title = "确认操作", message, confirmLabel = "确认", danger = true }) {
  const dialog = byId("action-confirm");
  const titleNode = byId("confirm-title");
  const messageNode = byId("confirm-message");
  const cancelButton = byId("confirm-cancel");
  const proceedButton = byId("confirm-proceed");
  if (!dialog || typeof dialog.showModal !== "function") {
    showToast("当前页面无法显示确认窗口，操作未执行。", true);
    return Promise.resolve(false);
  }

  if (settleConfirmation) settleConfirmation(false);
  const lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  titleNode.textContent = title;
  messageNode.textContent = message || "此操作无法撤销。";
  proceedButton.textContent = confirmLabel;
  proceedButton.classList.toggle("danger-action", danger);
  proceedButton.classList.toggle("primary-action", !danger);

  return new Promise((resolve) => {
    const cleanup = () => {
      cancelButton.removeEventListener("click", onCancel);
      proceedButton.removeEventListener("click", onProceed);
      dialog.removeEventListener("cancel", onDialogCancel);
      dialog.removeEventListener("click", onBackdropClick);
      if (settleConfirmation === finish) settleConfirmation = null;
      lastFocused?.focus?.();
    };
    const finish = (accepted) => {
      cleanup();
      if (dialog.open) dialog.close();
      resolve(accepted);
    };
    const onCancel = () => finish(false);
    const onProceed = () => finish(true);
    const onDialogCancel = (event) => {
      event.preventDefault();
      finish(false);
    };
    const onBackdropClick = (event) => {
      if (event.target === dialog) finish(false);
    };

    settleConfirmation = finish;
    cancelButton.addEventListener("click", onCancel);
    proceedButton.addEventListener("click", onProceed);
    dialog.addEventListener("cancel", onDialogCancel);
    dialog.addEventListener("click", onBackdropClick);
    dialog.showModal();
    proceedButton.focus();
  });
}

function setSaveState(message = "") {
  byId("save-state").textContent = message;
}

function channelTemplate(channel = {}, index = 0) {
  const item = {
    id: channel.id || `channel_${index + 1}`,
    name: channel.name || "",
    enabled: channel.enabled !== false,
    fallback_enabled: channel.fallback_enabled !== false,
    reference_image_enabled: channel.reference_image_enabled !== false,
    interface_mode: channel.interface_mode || "auto",
    protocol: channel.protocol || "auto",
    image_edit_transport: channel.image_edit_transport || "auto",
    base_url: channel.base_url || "",
    model: channel.model || "",
    image_edit_model: channel.image_edit_model || "",
    text_to_image_model: channel.text_to_image_model || "",
    timeout: channel.timeout || 120,
    priority: channel.priority ?? 0,
    daily_limit: channel.daily_limit ?? -1,
    models: channel.models || [],
    image_resolution: channel.image_resolution || "",
    image_quality: channel.image_quality || "",
    image_output_format: channel.image_output_format || "auto",
    image_frame_count: channel.image_frame_count ?? 9,
    image_frame_duration_ms: channel.image_frame_duration_ms ?? 200,
    image_complexity: channel.image_complexity || "auto",
    image_aspect_ratio: channel.image_aspect_ratio || "",
    api_keys_masked: channel.api_keys_masked || "",
  };
  const masked = item.api_keys_masked ? `已配置：${item.api_keys_masked}` : "每行一个 API Key";
  const modelListId = `channel-model-list-${index}`;
  const protocolLabels = state.config?.protocol_labels || { auto: "OpenAI 兼容（默认）" };
  const protocolOptions = Object.entries(protocolLabels)
    .map(([value, label]) => `<option value="${escapeHtml(value)}" ${item.protocol === value ? "selected" : ""}>${escapeHtml(label)}</option>`)
    .join("");
  return `
    <article class="channel-row" data-index="${index}" data-original-id="${escapeHtml(channel.id || "")}">
      <div class="row-top">
        <div class="row-title"><span class="status-dot ${item.enabled ? "ok" : "off"}"></span><span>渠道 ${index + 1}</span></div>
        <div class="row-actions"><button class="model-refresh-button" type="button" data-refresh-channel-models="${index}">刷新模型</button><button class="remove-button" type="button" data-remove-channel="${index}" title="删除渠道" aria-label="删除渠道">×</button></div>
      </div>
      <div class="form-grid">
        <label class="field"><span>渠道 ID</span><input data-channel="id" value="${escapeHtml(item.id)}" /><small class="field-hint">唯一标识，只能使用字母、数字、下划线和连字符；可用于管理员切换主渠道。</small></label>
        <label class="field"><span>显示名称</span><input data-channel="name" value="${escapeHtml(item.name)}" /><small class="field-hint">仅用于 Dashboard 和状态展示，留空时显示渠道 ID。</small></label>
        <label class="field"><span>接口模式</span><select data-channel="interface_mode">
          ${["auto", "openai_chat", "openai_image", "gemini_official", "custom_endpoint"].map((kind) => `<option value="${kind}" ${item.interface_mode === kind ? "selected" : ""}>${kind}</option>`).join("")}
        </select><small class="field-hint">auto 按模型选择优先协议；openai_chat / openai_image 指定优先协议。仅在明确的协议或格式不兼容时有限回退；完整 custom_endpoint 不跨协议。</small></label>
        <label class="field"><span>原生协议</span><select data-channel="protocol">
          ${protocolOptions}
        </select><small class="field-hint">默认 auto 走 OpenAI 兼容协议。选择 grok / agnes / novelai / jimeng 后，会改用对应厂商的原生请求体，接口地址与模型可留空以使用官方默认值。</small></label>
        <label class="field"><span>图生图上传格式</span><select data-channel="image_edit_transport">
          ${[["auto", "自动"], ["multipart", "multipart 文件上传"], ["json", "JSON / Base64"]].map(([kind, label]) => `<option value="${kind}" ${item.image_edit_transport === kind ? "selected" : ""}>${label}</option>`).join("")}
        </select><small class="field-hint">Images API 带参考图时，auto 为 gpt-image-* 优先 multipart，其他模型优先 JSON；格式不兼容时有限回退。显式选择 multipart 或 json 后不切换上传格式。</small></label>
        <label class="field"><span>超时（秒）</span><input data-channel="timeout" type="number" min="5" value="${escapeHtml(item.timeout)}" /><small class="field-hint">单次请求的最长等待时间。超时后会尝试下一个可回退渠道。</small></label>
        <label class="field full"><span>接口地址</span><input data-channel="base_url" value="${escapeHtml(item.base_url)}" placeholder="https://api.example.com" /><small class="field-hint">OpenAI Images/New API 填站点基础地址，例如 https://example.com；程序会自动补齐 /v1/images/generations 或 /v1/images/edits。自定义接口才填写完整地址。</small></label>
        <label class="field full"><span>API Key</span><textarea data-channel="api_keys" rows="2" placeholder="${escapeHtml(masked)}"></textarea><small class="field-hint">每行一个 Key，可轮换使用。已有 Key 不会回显；留空保存会保留原值。</small></label>
        ${item.api_keys_masked ? '<label class="toggle-field full"><input data-channel="clear_api_keys" type="checkbox" /><span class="toggle-copy"><span>清除已保存的 API Key</span><small class="field-hint">保存后永久删除该渠道的所有 Key。</small></span></label>' : ""}
        <label class="field"><span>优先级</span><input data-channel="priority" type="number" min="-1000000" max="1000000" value="${item.priority}" /><small class="field-hint">数值越大越先调用，同值按列表顺序。明确指定的主渠道仍优先。</small></label>
        <label class="field"><span>每日总额度（次数）</span><input data-channel="daily_limit" type="number" min="-1" max="2147483647" value="${item.daily_limit}" /><small class="field-hint">全会话共用；-1 不限，0 停用。成功扣 1 次，失败退回；北京时间次日 0 点恢复。</small></label>
        <label class="field"><span>生图分辨率</span><select data-channel="image_resolution">${["", "1K", "2K", "4K"].map(v => `<option value="${v}" ${item.image_resolution === v ? "selected" : ""}>${v || "自动"}</option>`).join("")}</select><small class="field-hint">仅为本渠道默认值；显式参数及提示词尺寸优先。</small></label>
        <label class="field"><span>Images API 质量</span><select data-channel="image_quality">${["", "auto", "low", "medium", "high", "xhigh", "max"].map(v => `<option value="${v}" ${item.image_quality === v ? "selected" : ""}>${v || "自动"}</option>`).join("")}</select><small class="field-hint">仅用于 gpt-image-* 的 Images 请求；质量与分辨率独立，高质量通常增加耗时与用量。xhigh/max 需要模型与渠道支持。</small></label>
        <label class="field"><span>输出格式</span><select data-channel="image_output_format">${["auto", "png", "jpeg", "webp", "gif"].map(v => `<option value="${v}" ${item.image_output_format === v ? "selected" : ""}>${v === "auto" ? "auto（模型默认）" : v}</option>`).join("")}</select><small class="field-hint">GIF 需要模型及 Images 渠道支持，例如 GPT Image 2.6；使用自动尺寸并保留完整动画。auto 不发送格式参数；需要特定效果时可在预设中指定。</small></label>
        <label class="field"><span>GIF 帧数</span><input data-channel="image_frame_count" type="number" min="2" max="16" step="1" value="${item.image_frame_count}" /><small class="field-hint">仅 GIF 请求生效，2–16 帧；更多帧通常增加用量与耗时。</small></label>
        <label class="field"><span>GIF 每帧时长（毫秒）</span><input data-channel="image_frame_duration_ms" type="number" min="20" max="2000" step="10" value="${item.image_frame_duration_ms}" /><small class="field-hint">仅 GIF 请求生效，20–2000，必须为 10 的倍数。</small></label>
        <label class="field"><span>Images API 复杂度</span><select data-channel="image_complexity">${["auto", "low", "medium", "high"].map(v => `<option value="${v}" ${item.image_complexity === v ? "selected" : ""}>${v}</option>`).join("")}</select><small class="field-hint">auto 不发送复杂度参数；仅支持此参数的模型和渠道可用。</small></label>
        <label class="field"><span>默认比例</span><select data-channel="image_aspect_ratio">${["", "1:1", "16:9", "9:16", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "21:9"].map(v => `<option value="${v}" ${item.image_aspect_ratio === v ? "selected" : ""}>${v || "自动"}</option>`).join("")}</select><small class="field-hint">本渠道指定比例也适用于参考图；提示词及显式参数优先。</small></label>
        <label class="field full"><span>模型回退顺序（每行一个）</span><textarea data-channel="models" rows="3" placeholder="model-a&#10;model-b">${escapeHtml(item.models.join("\n"))}</textarea><small class="field-hint">按顺序尝试完才换渠道。带参考图/文生图专用模型优先，然后此列表；留空沿用默认模型。手动指定模型时只用指定模型。</small></label>
        <label class="field"><span>默认模型</span><input data-channel="model" list="${modelListId}" value="${escapeHtml(item.model)}" /><small class="field-hint">图生图和未指定模型的请求使用此模型。</small></label>
        <label class="field"><span>带参考图模型（可选）</span><input data-channel="image_edit_model" list="${modelListId}" value="${escapeHtml(item.image_edit_model)}" /><small class="field-hint">人设拍照、头像图生图和参考图请求优先使用；留空时用默认模型。应填写该渠道实际支持的图片编辑/多模态模型。</small></label>
        <label class="field"><span>文生图模型（可选）</span><input data-channel="text_to_image_model" list="${modelListId}" value="${escapeHtml(item.text_to_image_model)}" /><small class="field-hint">显式文生图优先使用此模型；留空时使用默认模型。</small></label>
        <label class="toggle-field"><input data-channel="enabled" type="checkbox" ${item.enabled ? "checked" : ""} /><span class="toggle-copy"><span>启用渠道</span><small class="field-hint">关闭后该渠道不会被主路由或回退流程调用。</small></span></label>
        <label class="toggle-field"><input data-channel="reference_image_enabled" type="checkbox" ${item.reference_image_enabled ? "checked" : ""} /><span class="toggle-copy"><span>允许带参考图请求</span><small class="field-hint">关闭后渠道仍可文生图，但人设拍照、头像图生图和带参考图请求会跳过它。</small></span></label>
        <label class="toggle-field"><input data-channel="fallback_enabled" type="checkbox" ${item.fallback_enabled ? "checked" : ""} /><span class="toggle-copy"><span>允许作为回退渠道</span><small class="field-hint">前方已尝试的渠道报错后，才会按优先级尝试此渠道。</small></span></label>
      </div>
      <datalist id="${modelListId}"></datalist>
    </article>`;
}

function readChannels() {
  return [...document.querySelectorAll(".channel-row")].map((row) => {
    const get = (key) => row.querySelector(`[data-channel="${key}"]`);
    const clearApiKeys = Boolean(get("clear_api_keys")?.checked);
    return {
      id: get("id").value.trim(),
      original_id: row.dataset.originalId || "",
      name: get("name").value.trim(),
      interface_mode: get("interface_mode").value,
      protocol: get("protocol")?.value || "auto",
      image_edit_transport: get("image_edit_transport").value,
      timeout: Number(get("timeout").value) || 120,
      base_url: get("base_url").value.trim(),
      api_keys: clearApiKeys ? "" : get("api_keys").value.trim(),
      clear_api_keys: clearApiKeys,
      priority: Number(get("priority").value),
      daily_limit: Number(get("daily_limit").value),
      models: get("models").value.split(/\r?\n/).map(v => v.trim()).filter(Boolean),
      image_resolution: get("image_resolution").value,
      image_quality: get("image_quality").value,
      image_output_format: get("image_output_format").value,
      image_frame_count: Number(get("image_frame_count").value),
      image_frame_duration_ms: Number(get("image_frame_duration_ms").value),
      image_complexity: get("image_complexity").value,
      image_aspect_ratio: get("image_aspect_ratio").value,
      model: get("model").value.trim(),
      image_edit_model: get("image_edit_model").value.trim(),
      text_to_image_model: get("text_to_image_model").value.trim(),
      enabled: get("enabled").checked,
      reference_image_enabled: get("reference_image_enabled").checked,
      fallback_enabled: get("fallback_enabled").checked,
    };
  });
}

function renderChannels() {
  const channels = state.config?.channels || [];
  byId("channel-list").innerHTML = channels.map(channelTemplate).join("") || '<p class="empty">尚未配置渠道。添加至少一个渠道后才能开始绘图。</p>';
  const current = state.config?.active_drawing_channel || "";
  const referenceCurrent = state.config?.reference_image_drawing_channel || "";
  const options = ['<option value="">自动（按优先级）</option>'].concat(channels.map((channel) => `<option value="${escapeHtml(channel.id)}" ${channel.id === current ? "selected" : ""}>${escapeHtml(channel.id)}${channel.name ? ` - ${escapeHtml(channel.name)}` : ""}</option>`));
  byId("active-channel").innerHTML = options.join("");
  const referenceOptions = ['<option value="">跟随主渠道</option>'].concat(channels.map((channel) => `<option value="${escapeHtml(channel.id)}" ${channel.id === referenceCurrent ? "selected" : ""}>${escapeHtml(channel.id)}${channel.name ? ` - ${escapeHtml(channel.name)}` : ""}</option>`));
  byId("reference-image-channel").innerHTML = referenceOptions.join("");
}

const PRESET_SOURCE_BADGES = {
  default: { icon: "📌", label: "自带", title: "插件出厂自带的预设" },
  modified: { icon: "✏️", label: "改过", title: "出厂预设，提示词已被修改" },
  custom: { icon: "✨", label: "自定义", title: "自己新增的预设" },
};

function presetSourceOf(preset) {
  const raw = String(preset?.source || "").toLowerCase();
  return PRESET_SOURCE_BADGES[raw] ? raw : "custom";
}

// Rows are always rendered so that readPresets() keeps seeing every preset;
// filtering only toggles visibility, otherwise saving would silently drop
// whatever the current filter hides.
function renderPresets() {
  const presets = state.config?.presets || [];
  const openPresetNames = new Set([...byId("preset-list").querySelectorAll(".preset-row[open]")]
    .map((row) => presets[Number(row.dataset.presetIndex)]?.name).filter(Boolean));
  const keyword = String(state.presetKeyword || "").trim().toLowerCase();
  const wanted = state.presetSource || "all";
  let visible = 0;
  const counts = { default: 0, modified: 0, custom: 0 };
  const markup = sortedPresetEntries(presets, state.presetSort).map(({ preset, index }) => {
    const source = presetSourceOf(preset);
    counts[source] += 1;
    const badge = PRESET_SOURCE_BADGES[source];
    const selectedChannels = presetChannelIds(preset);
    const referenceKey = preset.original_name || preset.name;
    const referenceCount = presetReferenceImages(referenceKey).length;
    const haystack = `${preset.name || ""}\n${preset.prompt || ""}`.toLowerCase();
    const promptPreview = String(preset.prompt || "").replace(/\s+/g, " ").trim();
    const hidden = (wanted !== "all" && source !== wanted) || (keyword && !haystack.includes(keyword));
    if (!hidden) visible += 1;
    return `
    <details class="preset-row${hidden ? " is-filtered" : ""}" data-preset-index="${index}" data-preset-source="${source}" ${openPresetNames.has(preset.name) ? "open" : ""}>
      <summary class="preset-row-summary">
        <span class="preset-summary-source preset-badge-${source}" title="${escapeHtml(badge.title)}">${badge.icon} ${escapeHtml(badge.label)}</span>
        <span class="preset-summary-copy"><strong data-preset-summary-name>${escapeHtml(preset.name || "未命名预设")}</strong><small data-preset-summary-prompt>${escapeHtml(promptPreview || "尚未填写提示词").slice(0, 180)}${promptPreview.length > 180 ? "…" : ""}</small></span>
        <span class="preset-summary-meta"><span class="preset-output-badge" data-preset-output-badge>${preset.image_output_format === "gif" ? "GIF 动图" : !preset.image_output_format || preset.image_output_format === "auto" ? "跟随渠道" : escapeHtml(String(preset.image_output_format).toUpperCase())}</span><span class="preset-aspect-badge" data-preset-aspect-badge>${escapeHtml(preset.image_aspect_ratio || "默认比例")}</span><span class="preset-route-badge" data-preset-channel-badge title="${escapeHtml(selectedChannels.join(" → "))}" ${selectedChannels.length ? "" : "hidden"}>${selectedChannels.length > 1 ? `${selectedChannels.length} 个渠道` : escapeHtml(selectedChannels[0] || "")}</span><span class="preset-reference-count" ${referenceCount ? "" : "hidden"}>参考图 ${referenceCount}</span></span>
        <span class="preset-row-chevron" aria-hidden="true">⌄</span>
      </summary>
      <div class="preset-row-body">
        <label class="field preset-name-field"><span>预设名称</span><input data-preset="name" value="${escapeHtml(preset.name)}" placeholder="预设名" aria-label="预设名称" /></label>
        <div class="preset-request-fields"><label class="field"><span>指定渠道与回退顺序</span>${presetChannelPicker(state.config?.channels || [], selectedChannels)}<small class="field-hint">全部取消时跟随默认路由。</small></label>${presetGenerationFields(preset)}</div>
        <label class="field full preset-prompt-field"><span>提示词</span><textarea data-preset="prompt" rows="8" placeholder="提示词">${escapeHtml(preset.prompt)}</textarea><small class="field-hint">建议把稳定的画面要求写在预设中；单次要求仍可在调用时追加。</small></label>
        <div class="preset-row-actions"><button class="quiet-action preset-reference-action" type="button" data-preset-reference-open="${escapeHtml(referenceKey)}">参考图${referenceCount ? ` · ${referenceCount}` : ""}</button><button class="remove-button" type="button" data-remove-preset="${index}" title="删除预设" aria-label="删除预设">删除预设</button></div>
      </div>
    </details>`;
  }).join("");
  byId("preset-list").innerHTML = markup || '<p class="empty">尚未配置预设。</p>';
  if (presets.length && !visible) {
    byId("preset-list").insertAdjacentHTML("beforeend", '<p class="empty">没有符合筛选条件的预设。</p>');
  }
  const counter = byId("preset-count");
  byId("preset-sort").value = state.presetSort;
  if (counter) {
    counter.textContent = presets.length
      ? `${visible}/${presets.length} 个 · 📌 ${counts.default} ✏️ ${counts.modified} ✨ ${counts.custom}`
      : "暂无预设";
  }
  const collectionCount = byId("preset-collection-count");
  if (collectionCount) collectionCount.textContent = presets.length ? `${visible} / ${presets.length} 项显示 · ${counts.custom} 自定义 · ${counts.modified} 改过 · ${counts.default} 自带` : "暂无预设";
  document.querySelectorAll("[data-preset-source]").forEach((node) => {
    if (node.classList.contains("preset-chip")) {
      node.classList.toggle("is-active", node.dataset.presetSource === wanted);
    }
  });
}

function syncPresetDrafts() {
  capturePresetDrafts(state.config?.presets || [], document);
}

function readPresets() {
  syncPresetDrafts();
  return (state.config?.presets || []).map((preset) => ({
    ...preset, ...normalizePresetGenerationOptions(preset), name: preset.name.trim(), prompt: preset.prompt.trim(),
  })).filter((item) => item.name || item.prompt);
}

function renderOverview() {
  const config = state.config || {};
  const channels = config.channels || [];
  const enabled = channels.filter((item) => item.enabled).length;
  const dailyStats = state.usage?.daily_stats || {};
  const daily = dailyStats.users ? Object.values(dailyStats.users).reduce((sum, count) => sum + Number(count || 0), 0) : 0;
  byId("metric-channels").textContent = String(enabled);
  byId("metric-today").textContent = String(daily);
  byId("metric-presets").textContent = String((config.presets || []).length);
  byId("metric-references").textContent = String(config.references?.stats?.total_images || 0);
  const prefixTarget = byId("metric-prefix");
  if (prefixTarget) {
    const marker = String(config.command_prefix || "");
    prefixTarget.textContent = marker || "无";
    prefixTarget.title = marker
      ? `AstrBot 唤醒词为 ${marker}，命令需写成 ${marker}文生图 这样`
      : "AstrBot 未设置唤醒词，需要 @机器人 或私聊才能触发命令";
  }
  const active = config.active_drawing_channel || "自动";
  byId("overview-channels").innerHTML = channels.map((channel) => {
    const role = channel.id === active ? "主渠道" : (channel.fallback_enabled ? "备用" : "不回退");
    const stateClass = channel.enabled ? (channel.id === active ? "active" : "ok") : "off";
    return `<div class="overview-route-chip ${stateClass}">
      <i class="status-dot ${channel.enabled ? "ok" : "off"}" aria-hidden="true"></i>
      <strong>${escapeHtml(channel.id)}</strong>
      <small>${escapeHtml(channel.model || channel.name || channel.interface_mode || "未填模型")}</small>
      <span>${role}</span>
    </div>`;
  }).join("") || '<span class="overview-dispatch-empty">尚未配置绘图渠道，请先添加渠道。</span>';
  renderDailyUsage("overview-usage", dailyStats);
  renderOverviewRecent();
  updateStatusBar();
}

function renderOverviewRecent() {
  const target = byId("overview-recent");
  if (!target) return;
  const records = Array.isArray(state.overviewRecent) ? state.overviewRecent : [];
  if (!records.length) {
    target.innerHTML = '<p class="overview-recent-empty">暂无成功记录。成功返回的图片会在这里显示。</p>';
    return;
  }
  target.innerHTML = records.slice(0, 4).map((record) => {
    const id = String(record.id || "").trim();
    const kind = String(record.generation_kind || "text_to_image") === "image_to_image" ? "图生图" : "文生图";
    const title = String(record.preset || "").trim() || kind;
    const route = formatGenerationChannel(record);
    const context = record.group_id
      ? `群聊 · ${formatIdentity(record.group_name, record.group_id, "群")}`
      : `私聊 · ${formatIdentity(record.user_name, record.user_id, "用户")}`;
    const preview = record.image_available && id
      ? `<img data-generation-preview-id="${escapeHtml(id)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" />`
      : '<span class="overview-recent-fallback">缓存图片不可用</span>';
    return `<article class="overview-recent-item">
      <div class="overview-recent-preview${record.image_available && id ? " loading" : " failed"}">${preview}${record.image_available && id ? imageViewerButton(id) : ""}</div>
      <div class="overview-recent-copy">
        <div class="overview-recent-meta"><span class="overview-recent-kind ${kind === "图生图" ? "image" : "text"}">${kind}</span><time>${escapeHtml(formatHistoryTime(record.created_at))}</time></div>
        <strong title="${escapeHtml(title)}">${escapeHtml(title)}</strong>
        <small title="${escapeHtml(route.title)}">${escapeHtml(route.label)}</small>
        <small title="${escapeHtml(context)}">${escapeHtml(context)}</small>
      </div>
    </article>`;
  }).join("");
  queueGenerationPreviews();
}

async function loadOverviewRecent(force = false) {
  const now = Date.now();
  if (!force && state.overviewRecentLoadedAt && now - state.overviewRecentLoadedAt < OVERVIEW_RECENT_CACHE_TTL_MS) {
    renderOverviewRecent();
    return;
  }
  const target = byId("overview-recent");
  if (target && !state.overviewRecent.length) {
    target.innerHTML = '<p class="overview-recent-empty loading">正在读取最近成功记录…</p>';
  }
  try {
    const response = await bridge.apiGet("generation_history", {
      limit: 4,
      offset: 0,
      favorite_only: "0",
      mode: "all",
    });
    if (!response?.success) throw new Error(response?.message || "最近成功记录暂时不可用");
    state.overviewRecent = Array.isArray(response.records) ? response.records : [];
    state.overviewRecentLoadedAt = Date.now();
    renderOverviewRecent();
  } catch (error) {
    console.warn("Linghui overview recent records unavailable", error);
    if (target) target.innerHTML = '<p class="overview-recent-empty">最近成功记录暂时不可用，请稍后刷新概览。</p>';
  }
}

function renderDailyUsage(targetId, dailyStats) {
  const target = byId(targetId);
  const stats = dailyStats && typeof dailyStats === "object" ? dailyStats : {};
  const labels = state.usage?.identity_labels || {};
  const toRows = (records, kind) => Object.entries(records && typeof records === "object" ? records : {})
    .map(([id, count]) => ({
      id,
      kind,
      name: kind === "群" ? labels.groups?.[id] : labels.users?.[id],
      count: Number(count || 0),
    }))
    .filter((row) => row.id && row.count > 0);
  const rows = [...toRows(stats.groups, "群"), ...toRows(stats.users, "用户")]
    .sort((left, right) => right.count - left.count || left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
  if (!rows.length) {
    target.innerHTML = '<p class="empty">暂无用量记录。</p>';
    return;
  }
  target.innerHTML = `<table><thead><tr><th>类型</th><th>名称 / ID</th><th>今日成功数</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(formatIdentity(row.name, row.id, row.kind))}</td><td>${escapeHtml(row.count)}</td></tr>`).join("")}</tbody></table>`;
}

function formatIdentity(name, id, kind) {
  const displayName = String(name || "").trim();
  const identityId = String(id || "").trim();
  const idLabel = kind === "群" ? "群号" : "QQ号";
  if (!identityId) return displayName || "未知";
  return displayName ? `${displayName}（${idLabel} ${identityId}）` : `${idLabel} ${identityId}`;
}

function renderCreditTable() {
  const users = state.usage?.users || [];
  const groups = state.usage?.groups || [];
  const rows = users.map((row) => ({ ...row, kind: "用户" })).concat(groups.map((row) => ({ ...row, kind: "群" })));
  const target = byId("credit-table");
  if (!rows.length) {
    target.innerHTML = '<p class="empty">暂无额度记录。</p>';
    return;
  }
  target.innerHTML = `<table><thead><tr><th>类型</th><th>名称 / ID</th><th>额度</th><th>签到</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(formatIdentity(row.name, row.id, row.kind))}</td><td>${escapeHtml(row.credits)}</td><td>${escapeHtml(row.checked_in || "-")}</td></tr>`).join("")}</tbody></table>`;
}

function formatBytes(rawBytes) {
  const bytes = Math.max(0, Number(rawBytes) || 0);
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

function formatHistoryTime(rawValue) {
  const date = new Date(rawValue || "");
  if (Number.isNaN(date.getTime())) return rawValue || "时间未知";
  return date.toLocaleString("zh-CN", { hour12: false });
}

function formatGenerationChannel(record) {
  const channelId = String(record?.channel_id || "").trim();
  const channelName = String(record?.channel_name || "").trim();
  if (!channelId && !channelName) {
    return {
      label: "渠道未记录",
      title: "这是一条升级前的成功记录，当时没有保存实际使用的渠道。",
      known: false,
    };
  }

  if (channelId.toLowerCase() === "legacy") {
    return {
      label: "旧版记录",
      title: "这条记录生成于统一渠道配置之前。",
      known: true,
    };
  }

  const label = channelName && channelName !== channelId
    ? `${channelId} · ${channelName}`
    : (channelId || channelName);
  return {
    label,
    title: `本次成功使用的绘图渠道：${label}`,
    known: true,
  };
}

function historyCacheKey(offset) {
  const groupId = encodeURIComponent(state.historyGroupId || "");
  const userId = encodeURIComponent(state.historyUserId || "");
  return `${state.historyFavoriteOnly ? "favorites" : "history"}:${state.historyMode}:${groupId}:${userId}:${Math.max(0, Number(offset) || 0)}`;
}

function invalidateGenerationHistoryCache() {
  state.historyCache.clear();
}

function clearGenerationPreviewLoading() {
  generationPreviewRenderToken += 1;
  generationPreviewObserver?.disconnect();
  generationPreviewObserver = null;
  generationPreviewQueue = [];
}

function setBoundedCache(cache, key, value, limit) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

async function loadGenerationPreview(image, renderToken) {
  const recordId = String(image.dataset.generationPreviewId || "").trim();
  if (!recordId || image.dataset.previewLoading === "true") return;
  delete image.dataset.previewQueued;
  image.dataset.previewLoading = "true";
  const container = image.closest(".generation-preview, .overview-recent-preview");
  container?.classList.add("loading");

  try {
    let preview = state.generationPreviewCache.get(recordId);
    if (!preview) {
      const response = await bridge.apiGet("generation_preview", { id: recordId });
      if (!response?.success || typeof response.preview !== "string" || !response.preview.startsWith("data:image/")) {
        throw new Error(response?.message || "预览内容不可用");
      }
      preview = response.preview;
      setBoundedCache(state.generationPreviewCache, recordId, preview, GENERATION_PREVIEW_CACHE_LIMIT);
    }
    if (renderToken !== generationPreviewRenderToken || !image.isConnected) {
      return;
    }
    image.src = preview;
    container?.classList.remove("loading");
  } catch (error) {
    console.warn("Linghui generation preview unavailable", error);
    container?.classList.remove("loading");
    container?.classList.add("failed");
  } finally {
    delete image.dataset.previewLoading;
  }
}

function drainGenerationPreviewQueue() {
  while (generationPreviewActive < GENERATION_PREVIEW_CONCURRENCY && generationPreviewQueue.length) {
    const job = generationPreviewQueue.shift();
    if (!job?.image?.isConnected || job.renderToken !== generationPreviewRenderToken) {
      delete job?.image?.dataset.previewQueued;
      continue;
    }
    generationPreviewActive += 1;
    void loadGenerationPreview(job.image, job.renderToken).finally(() => {
      generationPreviewActive -= 1;
      drainGenerationPreviewQueue();
    });
  }
}

function queueGenerationPreview(image, renderToken) {
  if (!image?.isConnected || image.dataset.previewQueued === "true" || image.dataset.previewLoading === "true") return;
  image.dataset.previewQueued = "true";
  generationPreviewQueue.push({ image, renderToken });
  drainGenerationPreviewQueue();
}

function queueGenerationPreviews() {
  const images = [...document.querySelectorAll(".generation-preview img[data-generation-preview-id], .overview-recent-preview img[data-generation-preview-id]")];
  if (!images.length) return;
  const renderToken = generationPreviewRenderToken;
  const beginLoad = (image) => queueGenerationPreview(image, renderToken);

  if (!("IntersectionObserver" in window)) {
    images.forEach(beginLoad);
    return;
  }
  generationPreviewObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      generationPreviewObserver?.unobserve(entry.target);
      beginLoad(entry.target);
    });
  }, { rootMargin: "360px 0px" });
  images.forEach((image) => generationPreviewObserver.observe(image));
}

async function loadGenerationPrompt(details) {
  const recordId = String(details?.dataset.generationPromptId || "").trim();
  const output = details?.querySelector("pre");
  if (!recordId || !output || details.dataset.promptLoaded === "true" || details.dataset.promptLoading === "true") return;
  details.dataset.promptLoading = "true";
  output.textContent = "正在加载提示词...";

  try {
    let prompt;
    if (state.generationPromptCache.has(recordId)) {
      prompt = state.generationPromptCache.get(recordId);
    } else {
      const response = await bridge.apiGet("generation_prompt", { id: recordId });
      if (!response?.success) throw new Error(response?.message || "提示词加载失败");
      prompt = String(response.prompt || "");
      setBoundedCache(state.generationPromptCache, recordId, prompt, GENERATION_PROMPT_CACHE_LIMIT);
    }
    output.textContent = prompt.trim() || "未记录提示词";
    details.dataset.promptLoaded = "true";
  } catch (error) {
    console.warn("Linghui generation prompt unavailable", error);
    output.textContent = "提示词加载失败，请稍后重试。";
  } finally {
    delete details.dataset.promptLoading;
  }
}

function sourceStatusText(status, sourceCount, availableCount) {
  const total = Math.max(0, Number(sourceCount) || 0);
  const available = Math.max(0, Number(availableCount) || 0);
  if (status === "cached") return `已缓存 ${total} 张实际输入原图`;
  if (status === "partial") return `已缓存 ${available} / ${total} 张输入原图`;
  if (status === "legacy_unavailable") return "旧版记录未缓存输入原图";
  if (status === "missing") return "本条输入原图缓存不可用";
  return "不含输入原图";
}

function sourcePreviewKey(recordId, sourceIndex) {
  return `${String(recordId || "").trim()}:${Math.max(0, Number(sourceIndex) || 0)}`;
}

async function loadGenerationSourcePreview(image) {
  const recordId = String(image?.dataset?.generationSourceId || "").trim();
  const sourceIndex = Number(image?.dataset?.generationSourceIndex || 0);
  if (!recordId || !Number.isInteger(sourceIndex) || sourceIndex < 1 || image.dataset.sourcePreviewLoading === "true") return;
  image.dataset.sourcePreviewLoading = "true";
  const tile = image.closest(".generation-source-tile");
  tile?.classList.add("loading");
  const cacheKey = sourcePreviewKey(recordId, sourceIndex);
  try {
    let preview = state.generationSourcePreviewCache.get(cacheKey);
    if (!preview) {
      const response = await bridge.apiGet("generation_source_preview", { id: recordId, index: sourceIndex });
      if (!response?.success || typeof response.preview !== "string" || !response.preview.startsWith("data:image/")) {
        throw new Error(response?.message || "输入原图预览不可用");
      }
      preview = response.preview;
      setBoundedCache(state.generationSourcePreviewCache, cacheKey, preview, GENERATION_SOURCE_PREVIEW_CACHE_LIMIT);
    }
    if (!image.isConnected) return;
    image.src = preview;
    tile?.classList.remove("loading");
  } catch (error) {
    console.warn("Linghui input-image preview unavailable", error);
    tile?.classList.remove("loading");
    tile?.classList.add("failed");
  } finally {
    delete image.dataset.sourcePreviewLoading;
  }
}

function renderGenerationSources(details, response) {
  const target = details?.querySelector(".generation-source-list");
  if (!target) return;
  const recordId = String(response?.id || details.dataset.generationSourcesId || "").trim();
  const status = String(response?.source_status || "");
  const sources = Array.isArray(response?.sources) ? response.sources : [];
  const candidates = Array.isArray(response?.legacy_candidates) ? response.legacy_candidates : [];
  const message = String(response?.message || "").trim();
  const actualTiles = sources.map((source) => {
    const index = Number(source.source_index || 0);
    const available = bool(source.available);
    const size = source.width && source.height ? `${source.width} × ${source.height}` : "尺寸未知";
    const image = available
      ? `<img class="generation-source-image" data-generation-source-id="${escapeHtml(recordId)}" data-generation-source-index="${index}" alt="输入原图 ${index}" loading="lazy" decoding="async" />`
      : "<span class=\"generation-source-fallback\">原图缓存不可用</span>";
    return `<figure class="generation-source-tile${available ? " loading" : " failed"}">
      <div class="generation-source-preview">${image}${available ? imageViewerButton(recordId, index) : ""}</div>
      <figcaption>输入原图 ${index} · ${escapeHtml(size)} · ${escapeHtml(formatBytes(source.size_bytes))}</figcaption>
      <button type="button" class="quiet-action source-download" data-history-source-download="${escapeHtml(recordId)}" data-history-source-index="${index}" ${available ? "" : "disabled"}>下载原图</button>
    </figure>`;
  }).join("");
  const candidateTiles = candidates.map((candidate) => {
    const preview = typeof candidate.preview === "string" && candidate.preview.startsWith("data:image/")
      ? `<img class="generation-source-image candidate" src="${escapeHtml(candidate.preview)}" alt="${escapeHtml(candidate.label || "当前参考图候选")}" loading="lazy" decoding="async" />`
      : "<span class=\"generation-source-fallback\">当前候选图不可用</span>";
    return `<figure class="generation-source-tile candidate">
      <div class="generation-source-preview">${preview}</div>
      <figcaption><strong>${escapeHtml(candidate.label || "当前参考图候选")}</strong><small>${escapeHtml(candidate.notice || "这不是生成当时的输入原图。")}</small></figcaption>
    </figure>`;
  }).join("");
  // Legacy records already have one explicit warning below. Avoid adding a
  // second, identical empty-state sentence below it.
  const noActual = status !== "legacy_unavailable" && !actualTiles && !candidateTiles
    ? `<p class="generation-source-empty">${escapeHtml(message || sourceStatusText(status, response?.source_count, response?.available_count))}</p>`
    : "";
  const legacyNote = status === "legacy_unavailable"
    ? `<p class="generation-source-legacy">${escapeHtml(message || "旧版记录未缓存当次输入图，下面若显示候选，仅来自当前预设或人设配置，并非历史原图。")}</p>`
    : "";
  target.innerHTML = `${legacyNote}<div class="generation-source-grid">${actualTiles}${candidateTiles}</div>${noActual}`;
  target.querySelectorAll("img[data-generation-source-id]").forEach((image) => { void loadGenerationSourcePreview(image); });
}

async function loadGenerationSources(details) {
  const recordId = String(details?.dataset?.generationSourcesId || "").trim();
  const target = details?.querySelector(".generation-source-list");
  if (!recordId || !target || details.dataset.sourcesLoading === "true" || details.dataset.sourcesLoaded === "true") return;
  details.dataset.sourcesLoading = "true";
  target.innerHTML = '<p class="generation-source-empty">正在加载输入原图…</p>';
  try {
    let response = state.generationSourceCache.get(recordId);
    if (!response) {
      response = await bridge.apiGet("generation_sources", { id: recordId });
      if (!response?.success) throw new Error(response?.message || "输入原图加载失败");
      setBoundedCache(state.generationSourceCache, recordId, response, GENERATION_SOURCE_CACHE_LIMIT);
    }
    if (!details.isConnected) return;
    renderGenerationSources(details, response);
    details.dataset.sourcesLoaded = "true";
  } catch (error) {
    console.warn("Linghui input-image metadata unavailable", error);
    target.innerHTML = `<p class="generation-source-empty">${escapeHtml(error.message || "输入原图加载失败，请稍后重试。")}</p>`;
  } finally {
    delete details.dataset.sourcesLoading;
  }
}

function renderHistoryIdentityFilters(filters = {}) {
  const options = filters.options && typeof filters.options === "object" ? filters.options : {};
  const groups = Array.isArray(options.groups) ? [...options.groups] : [];
  const users = Array.isArray(options.users) ? [...options.users] : [];
  const groupId = String(filters.group_id ?? state.historyGroupId ?? "");
  const userId = String(filters.user_id ?? state.historyUserId ?? "");
  state.historyGroupId = groupId;
  state.historyUserId = userId;

  if (groupId && groupId !== "__private__" && !groups.some((item) => String(item.id || "") === groupId)) {
    groups.unshift({ id: groupId, name: "", count: 0 });
  }
  if (userId && !users.some((item) => String(item.id || "") === userId)) {
    users.unshift({ id: userId, name: "", count: 0 });
  }

  const groupSelect = byId("history-group-filter");
  const privateCount = Math.max(0, Number(options.private_count) || 0);
  if (groupSelect) {
    const privateOption = privateCount > 0 || groupId === "__private__"
      ? `<option value="__private__">仅私聊 · ${privateCount}</option>`
      : "";
    groupSelect.innerHTML = `<option value="">全部会话</option>${privateOption}${groups.map((item) => {
      const id = String(item.id || "");
      const label = formatIdentity(item.name, id, "群");
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)} · ${Math.max(0, Number(item.count) || 0)}</option>`;
    }).join("")}`;
    groupSelect.value = groupId;
  }

  const userSelect = byId("history-user-filter");
  if (userSelect) {
    userSelect.innerHTML = `<option value="">全部用户</option>${users.map((item) => {
      const id = String(item.id || "");
      const label = formatIdentity(item.name, id, "用户");
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)} · ${Math.max(0, Number(item.count) || 0)}</option>`;
    }).join("")}`;
    userSelect.value = userId;
  }
}

function renderGenerationHistory() {
  clearGenerationPreviewLoading();
  const history = state.history || {};
  const summary = history.summary || {};
  const viewSummary = history.view_summary || summary;
  const pagination = history.pagination || {};
  const records = history.records || [];
  const retentionDays = Math.max(1, Number(history.retention_days) || 7);
  const favoriteOnly = bool(history.favorite_only);
  const responseMode = String(history.mode || state.historyMode || "all");
  const mode = ["all", "text_to_image", "image_to_image"].includes(responseMode) ? responseMode : "all";
  state.historyFavoriteOnly = favoriteOnly;
  state.historyMode = mode;
  renderHistoryIdentityFilters(history.filters || {});

  byId("history-total").textContent = String(pagination.total ?? viewSummary.total ?? 0);
  byId("history-today").textContent = String(viewSummary.today ?? 0);
  byId("history-protected").textContent = String(viewSummary.protected ?? 0);
  byId("history-size").textContent = formatBytes(viewSummary.size_bytes);
  setTabBadge("favorites", Number(summary.protected || 0));
  if (!favoriteOnly && mode !== "all") {
    setTabBadge(mode === "image_to_image" ? "image-to-image" : "history", Number(viewSummary.today || 0));
  }
  updateStatusBar();
  const cleanupButton = byId("history-cleanup");
  if (cleanupButton) {
    const cleanupHint = `清理超过 ${retentionDays} 天且未收藏、未锁定的缓存；没有到期内容时不会删除任何东西`;
    cleanupButton.title = cleanupHint;
    cleanupButton.setAttribute("aria-label", cleanupHint);
  }
  const purgeButton = byId("history-purge");
  if (purgeButton) {
    const protectedRecords = Math.max(0, Number(summary.protected) || 0);
    const removable = Math.max(0, (Number(summary.total) || 0) - protectedRecords);
    purgeButton.hidden = favoriteOnly;
    purgeButton.disabled = removable <= 0;
    const purgeHint = removable > 0
      ? `删除全部 ${removable} 条未收藏、未锁定的记录及其图片，已收藏或锁定的 ${protectedRecords} 条保留；不受当前筛选影响`
      : "现在没有可清空的未收藏记录";
    purgeButton.title = purgeHint;
    purgeButton.setAttribute("aria-label", purgeHint);
  }
  document.querySelectorAll("[data-history-mode]").forEach((button) => {
    const selected = button.dataset.historyMode === mode;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  });

  const target = byId("generation-history-list");
  if (!records.length) {
    const filtered = Boolean(state.historyGroupId || state.historyUserId);
    target.innerHTML = `<p class="empty">${filtered ? "当前群聊或个人筛选下暂无成功记录。" : "暂无成功记录。后续每张成功返回的图片会自动缓存并显示在这里。"}</p>`;
  } else {
    target.innerHTML = records.map((record) => {
      const id = String(record.id || "");
      const isFavorite = bool(record.favorite);
      const isLocked = bool(record.locked);
      const hasPrompt = bool(record.has_prompt);
      const generationKind = String(record.generation_kind || "text_to_image");
      const sourceStatus = String(record.source_status || "not_applicable");
      const sourceCount = Math.max(0, Number(record.source_count) || 0);
      const sourceAvailableCount = Math.max(0, Number(record.source_available_count) || 0);
      const isImageToImage = generationKind === "image_to_image";
      const user = formatIdentity(record.user_name, record.user_id, "用户");
      const owner = record.group_id ? formatIdentity(record.group_name, record.group_id, "群") : "私聊";
      const dimension = record.width && record.height ? `${record.width} × ${record.height}` : "尺寸未知";
      const model = record.model || "未记录模型";
      const preset = record.preset || "无预设";
      const taskType = record.task_type || "成功图片";
      const protection = [isFavorite ? "已收藏" : "", isLocked ? "已锁定" : ""].filter(Boolean);
      const sourceBadge = isImageToImage
        ? '<span class="generation-kind-badge image">图生图</span>'
        : "<span class=\"generation-kind-badge text\">文生图</span>";
      const channel = formatGenerationChannel(record);
      const channelBadge = `<span class="generation-route-badge${channel.known ? "" : " unknown"}" title="${escapeHtml(channel.title)}">${escapeHtml(channel.label)}</span>`;
      const previewId = record.image_available && id ? id : "";
      const image = previewId
        ? `<img data-generation-preview-id="${escapeHtml(previewId)}" alt="成功图片预览" loading="lazy" decoding="async" />`
        : `<span class="generation-preview-fallback">${record.image_available ? "预览不可用" : "缓存图片不可用"}</span>`;
      const sourceSummary = sourceStatus === "cached"
        ? `输入原图 · 已缓存 ${sourceCount} 张`
        : (sourceStatus === "partial" ? `输入原图 · 已缓存 ${sourceAvailableCount} / ${sourceCount} 张` : "输入原图");
      const sourceSection = isImageToImage && id
        ? `<details class="generation-sources" data-generation-sources-id="${escapeHtml(id)}"><summary>${escapeHtml(sourceSummary)}</summary><div class="generation-source-list"><p class="generation-source-empty">展开后加载实际用于本次请求的输入原图。</p></div></details>`
        : "";
      return `
        <article class="generation-record${isFavorite || isLocked ? " protected" : ""}${isImageToImage ? " image-to-image" : ""}">
          <div class="generation-preview${previewId ? " loading" : ""}">${image}${previewId ? imageViewerButton(id) : ""}</div>
          <div class="generation-record-main">
            <div class="generation-record-topline">
              <div class="generation-record-title"><strong>${escapeHtml(taskType)}</strong><span>${escapeHtml(formatHistoryTime(record.created_at))}</span><div class="generation-record-badges">${sourceBadge}${channelBadge}</div></div>
              <div class="generation-record-actions">
                <button type="button" class="history-icon-button download" data-history-download="${escapeHtml(id)}" title="下载原图" aria-label="下载原图" ${record.image_available ? "" : "disabled"}>↓</button>
                <button type="button" class="history-icon-button studio" data-history-studio="${escapeHtml(id)}" title="加入图像工作台的身份槽" aria-label="加入图像工作台的身份槽" ${record.image_available ? "" : "disabled"}>◇</button>
                <button type="button" class="history-icon-button${isFavorite ? " active" : ""}" data-history-favorite="${escapeHtml(id)}" data-history-value="${String(!isFavorite)}" title="${isFavorite ? "取消收藏" : "收藏并永久保留"}" aria-label="${isFavorite ? "取消收藏" : "收藏并永久保留"}" aria-pressed="${String(isFavorite)}">★</button>
                <button type="button" class="history-icon-button${isLocked ? " active locked" : ""}" data-history-lock="${escapeHtml(id)}" data-history-value="${String(!isLocked)}" title="${isLocked ? "解除锁定" : "锁定并永久保留"}" aria-label="${isLocked ? "解除锁定" : "锁定并永久保留"}" aria-pressed="${String(isLocked)}">▣</button>
                <button type="button" class="history-icon-button danger" data-history-delete="${escapeHtml(id)}" title="删除成功记录" aria-label="删除成功记录">×</button>
              </div>
            </div>
            <div class="generation-meta">
              <span>用户 ${escapeHtml(user)}</span><span>${escapeHtml(owner)}</span><span>${escapeHtml(dimension)}</span><span>${escapeHtml(formatBytes(record.size_bytes))}</span><span>${escapeHtml(model)}</span><span>${escapeHtml(preset)}</span>
            </div>
            ${protection.length ? `<div class="generation-protection">${protection.map((label) => `<span>${label}</span>`).join("")}</div>` : ""}
            ${sourceSection}
            <details class="generation-prompt"${hasPrompt && id ? ` data-generation-prompt-id="${escapeHtml(id)}"` : ""}><summary>请求提示词</summary><pre>${hasPrompt ? "展开后加载" : "未记录提示词"}</pre></details>
          </div>
        </article>`;
    }).join("");
  }

  const total = Math.max(0, Number(pagination.total) || 0);
  const limit = Math.max(1, Number(pagination.limit) || HISTORY_PAGE_SIZE);
  const offset = Math.max(0, Number(pagination.offset) || 0);
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));
  const controls = byId("generation-history-pagination");
  controls.hidden = total <= limit;
  byId("history-page-status").textContent = `第 ${page} / ${pages} 页，共 ${total} 条`;
  byId("history-prev").disabled = offset <= 0;
  byId("history-next").disabled = offset + limit >= total;
  queueGenerationPreviews();
}

function renderRouteHealth() {
  const target = byId("route-health-list");
  if (!target) return;
  const health = state.routeHealth || {};
  const note = byId("route-health-note");
  if (note) {
    let summary = "本服务器累计请求统计，重载后保留；延迟取各渠道最近 200 次成功请求。";
    if (health.history_records > 0) summary += ` 已从保留记录恢复 ${Number(health.history_records)} 条请求明细，早期未保存的数据无法补齐。`;
    if (health.persistent === false || health.persistence_ok === false) summary += ` 统计尚未落盘：${health.persistence_error || "数据目录不可写"}，请及时检查。`;
    else if (health.load_warning) summary += " 部分旧统计读取异常，当前展示可恢复的有效记录。";
    note.textContent = summary;
  }
  const channels = Array.isArray(health.channels) ? health.channels : [];
  if (!channels.length) {
    target.innerHTML = '<p class="empty">尚无渠道健康数据。保存渠道并完成至少一次请求后会显示统计。</p>';
    return;
  }
  target.innerHTML = channels.map((channel) => {
    const successes = Math.max(0, Number(channel.successes) || 0);
    const failures = Math.max(0, Number(channel.failures) || 0);
    const rate = successes + failures ? `${(Number(channel.success_rate || 0) * 100).toFixed(1)}%` : "暂无样本";
    const durationSamples = Math.max(0, Number(channel.duration_sample_count) || 0);
    const latency = durationSamples ? `${Number(channel.p50_duration || 0).toFixed(1)}s / ${Number(channel.p95_duration || 0).toFixed(1)}s` : "暂无耗时样本";
    const stateLabel = channel.quota_exhausted ? "日额度用完，次日恢复" : channel.cooling_down ? `冷却 ${Number(channel.cooldown_remaining || 0).toFixed(0)}s` : (channel.enabled ? "可调度" : "未启用");
    const stateClass = channel.quota_exhausted ? "disabled" : channel.cooling_down ? "cooling" : (channel.enabled ? "healthy" : "disabled");
    return `<article class="route-health-card ${stateClass}">
      <div class="route-health-title"><div><i class="status-dot ${channel.cooling_down ? "off" : "ok"}"></i><strong>${escapeHtml(channel.name || channel.id)}</strong><small>${escapeHtml(channel.id)}</small></div><span>${escapeHtml(stateLabel)}</span></div>
      <div class="route-health-metrics"><span><small>成功率</small><strong>${escapeHtml(rate)}</strong></span><span><small>成功 / 失败</small><strong>${successes} / ${failures}</strong></span><span><small>P50 / P95</small><strong title="${durationSamples} 个成功耗时样本">${escapeHtml(latency)}</strong></span><span><small>回退成功</small><strong>${Math.max(0, Number(channel.fallback_successes) || 0)}</strong></span></div>
      <p>优先级 ${escapeHtml(channel.priority ?? 0)} · 今日已用 ${escapeHtml(channel.daily_used ?? 0)} / ${channel.daily_limit >= 0 ? escapeHtml(channel.daily_limit) : "不限"} · 北京时间 0 点恢复</p>
      ${channel.last_error ? `<p title="${escapeHtml(channel.last_error)}">最近异常 · ${escapeHtml(channel.last_error_category || "未分类")} · ${escapeHtml(channel.last_error)}</p>` : ""}
    </article>`;
  }).join("");
}

async function loadRouteHealth() {
  const response = await bridge.apiGet("route_health");
  if (!response?.success) throw new Error(response?.message || "渠道健康状态读取失败");
  state.routeHealth = response.health || { channels: [] };
  renderRouteHealth();
}

function renderSessionOverrides() {
  const target = byId("session-override-list");
  if (!target) return;
  const data = state.sessionOverrides || {};
  const rows = Array.isArray(data.overrides) ? data.overrides : [];
  const enabled = data.enabled || {};
  const ttl = Number(data.ttl_minutes) || 0;
  const notice = [];
  if (enabled.model === false) notice.push("会话级模型切换已关闭");
  if (enabled.channel === false) notice.push("会话级渠道切换已关闭");
  notice.push(ttl > 0 ? `覆盖有效期 ${ttl} 分钟` : "覆盖永久保留，直到手动清除");
  const summary = `<p class="session-override-empty">当前 ${rows.length} 条会话覆盖 · ${escapeHtml(notice.join(" · "))}</p>`;
  if (!rows.length) {
    target.innerHTML = `<p class="session-override-empty">暂无会话覆盖。群友在自己的会话里用 #模型 或 #通道 切换后会出现在这里。${escapeHtml(notice.join(" · "))}</p>`;
    return;
  }
  const cards = rows.map((row) => {
    const sessionId = String(row.session_id || "");
    const label = row.label || sessionId || "未知会话";
    const scope = row.scope === "group" ? "群聊" : (row.scope === "private" ? "私聊" : "会话");
    const chips = [`<span>${escapeHtml(scope)}</span>`];
    if (row.channel_id) chips.push(`<span class="channel">渠道 ${escapeHtml(row.channel_name || row.channel_id)}</span>`);
    if (row.model) chips.push(`<span class="model">模型 ${escapeHtml(row.model)}</span>`);
    if (!row.channel_id && !row.model) chips.push('<span>跟随全局</span>');
    if (row.updated_at) chips.push(`<span class="expiry">更新 ${escapeHtml(row.updated_at)}</span>`);
    chips.push(`<span class="expiry">${row.expires_at ? `到期 ${escapeHtml(row.expires_at)}` : "不过期"}</span>`);
    return `<article class="session-override-card">
      <div><strong title="${escapeHtml(sessionId)}">${escapeHtml(label)}</strong><div class="session-override-meta">${chips.join("")}</div></div>
      <button class="remove-button" type="button" data-session-clear="${escapeHtml(sessionId)}" title="清除该会话覆盖" aria-label="清除该会话覆盖">×</button>
    </article>`;
  }).join("");
  target.innerHTML = summary + cards;
}
async function loadSessionOverrides() {
  const response = await bridge.apiGet("session_overrides");
  if (!response?.success) throw new Error(response?.message || "会话覆盖读取失败");
  state.sessionOverrides = response;
  renderSessionOverrides();
}

async function clearSessionOverride(sessionId) {
  const target = String(sessionId || "").trim();
  if (!target) return;
  const ok = await confirmAction({ title: "清除会话覆盖", message: "该会话会恢复普通渠道路由，并使用渠道配置的模型。", confirmLabel: "清除" });
  if (!ok) return;
  const response = await bridge.apiPost("session_overrides", { action: "clear", session_id: target });
  if (!response?.success) throw new Error(response?.message || "清除失败");
  showToast(response.message || "已清除该会话覆盖");
  await loadSessionOverrides();
}

async function clearAllSessionOverrides() {
  const ok = await confirmAction({ title: "清除全部会话覆盖", message: "所有群聊和私聊都会恢复普通渠道路由，并使用渠道配置的模型。", confirmLabel: "全部清除" });
  if (!ok) return;
  const response = await bridge.apiPost("session_overrides", { action: "clear_all" });
  if (!response?.success) throw new Error(response?.message || "清除失败");
  showToast(response.message || "已清除全部会话覆盖");
  await loadSessionOverrides();
}

async function refreshChannelModels(index) {
  const row = document.querySelector(`.channel-row[data-index="${Number(index)}"]`);
  if (!row) return;
  const channelId = row.querySelector('[data-channel="id"]')?.value?.trim();
  if (!channelId) throw new Error("请先填写并保存渠道 ID");
  const button = row.querySelector("[data-refresh-channel-models]");
  if (button) { button.disabled = true; button.textContent = "读取中…"; }
  try {
    const response = await bridge.apiGet("channel_models", { channel_id: channelId });
    if (!response?.success) throw new Error(response?.message || "模型列表刷新失败");
    const list = byId(`channel-model-list-${Number(index)}`);
    if (list) list.innerHTML = (response.models || []).map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.name || model.id)}</option>`).join("");
    showToast(`已读取 ${Number(response.count) || 0} 个模型，可在模型输入框中选择`);
  } finally {
    if (button) { button.disabled = false; button.textContent = "刷新模型"; }
  }
}

const TASK_STATUS_LABELS = {
  queued: "排队中", running: "进行中", generated: "等待发送", sending: "发送中",
  succeeded: "成功", failed: "失败", cancelled: "已取消", expired: "已过期",
  send_failed: "发送失败", possibly_sent: "可能已送达",
};

function renderTasks() {
  const response = state.tasks || {};
  const summary = response.summary || {};
  const tasks = Array.isArray(response.tasks) ? response.tasks : [];
  byId("task-total").textContent = String(summary.total ?? response.pagination?.total ?? 0);
  byId("task-active").textContent = String(summary.active ?? 0);
  byId("task-success").textContent = String((Number(summary.succeeded) || 0) + (Number(summary.possibly_sent) || 0));
  byId("task-failed").textContent = String((Number(summary.failed) || 0) + (Number(summary.send_failed) || 0) + (Number(summary.expired) || 0));
  setTabBadge("tasks", activeTaskCount());
  updateStatusBar();
  const target = byId("task-list");
  if (!tasks.length) {
    target.innerHTML = '<p class="empty">当前筛选下没有任务。</p>';
    return;
  }
  const activeStates = new Set(["queued", "running", "generated", "sending"]);
  target.innerHTML = tasks.map((task) => {
    const status = String(task.status || "failed");
    const active = activeStates.has(status);
    const canRerun = !active && status !== "succeeded" && status !== "possibly_sent";
    const canResend = status === "send_failed" && task.result_record_id && task.session_id && !String(task.session_id).startsWith("dashboard:");
    const progress = task.progress || {};
    const progressText = Number(progress.total) > 0 ? `${Number(progress.current) || 0} / ${Number(progress.total) || 0}` : "";
    const identity = task.group_id
      ? `${formatIdentity(task.user_name, task.user_id, "用户")} · ${formatIdentity(task.group_name, task.group_id, "群")}`
      : (task.user_id === "dashboard" ? "Dashboard" : `私聊 · ${formatIdentity(task.user_name, task.user_id, "用户")}`);
    const attempts = Array.isArray(task.attempt_chain) ? task.attempt_chain : [];
    return `<article class="task-card status-${escapeHtml(status)}">
      <div class="task-card-head"><div><span class="task-status">${escapeHtml(TASK_STATUS_LABELS[status] || status)}</span><strong>${escapeHtml(task.task_type || "绘图任务")}</strong><small>${escapeHtml(formatHistoryTime(task.created_at))}</small></div><div class="task-card-actions">${active ? `<button class="danger-action" type="button" data-task-action="cancel" data-task-id="${escapeHtml(task.id)}">取消</button>` : ""}${canRerun ? `<button class="quiet-action" type="button" data-task-action="rerun" data-task-id="${escapeHtml(task.id)}">强制重跑</button>` : ""}${canResend ? `<button class="primary-action" type="button" data-task-action="resend" data-task-id="${escapeHtml(task.id)}">重发图片</button>` : ""}${task.result_record_id ? `<button class="quiet-action" type="button" data-task-record="${escapeHtml(task.result_record_id)}">查看记录</button>` : ""}</div></div>
      <div class="task-meta"><span>${escapeHtml(identity)}</span><span>${escapeHtml(task.channel_name || task.channel_id || "尚未选定渠道")}</span><span>${escapeHtml(task.actual_model || task.requested_model || "尚未记录模型")}</span>${progressText ? `<span>进度 ${escapeHtml(progressText)}</span>` : ""}<span>耗时 ${Number(task.duration || 0).toFixed(1)}s</span></div>
      <details class="task-prompt"><summary>请求与尝试链</summary><pre>${escapeHtml(task.prompt || "未记录提示词")}</pre>${attempts.length ? `<div class="task-attempts">${attempts.map((attempt, attemptIndex) => `<span class="${attempt.success ? "success" : "failure"}"><b>#${attemptIndex + 1}</b>${escapeHtml(attempt.channel_name || attempt.channel_id || "渠道")} · ${escapeHtml(attempt.model || "模型未记录")} · ${Number(attempt.duration || 0).toFixed(1)}s${attempt.error_label ? ` · ${escapeHtml(attempt.error_label)}` : ""}</span>`).join("")}</div>` : ""}</details>
      ${task.error ? `<p class="task-error">${escapeHtml(task.error)}</p>` : ""}
    </article>`;
  }).join("");
}

async function loadTasks() {
  const response = await bridge.apiGet("generation_tasks", { limit: 100, offset: 0, status: state.taskStatus });
  if (!response?.success) throw new Error(response?.message || "任务中心读取失败");
  state.tasks = response;
  renderTasks();
  const currentStudioTaskId = byId("studio-run-state")?.dataset?.taskId;
  if (currentStudioTaskId) {
    const task = (response.tasks || []).find((item) => item.id === currentStudioTaskId);
    if (task) {
      byId("studio-run-state").textContent = `${TASK_STATUS_LABELS[task.status] || task.status}${task.channel_name || task.channel_id ? ` · ${task.channel_name || task.channel_id}` : ""}`;
      if (!["queued", "running", "generated", "sending"].includes(task.status)) stopTaskPolling();
    }
  }
}

let taskPollTimer = null;
function stopTaskPolling() {
  if (taskPollTimer) window.clearInterval(taskPollTimer);
  taskPollTimer = null;
}
function startTaskPolling() {
  stopTaskPolling();
  taskPollTimer = window.setInterval(() => {
    if (["tasks", "studio"].includes(document.body.dataset.activeTab)) void loadTasks().catch((error) => console.warn(error));
  }, 4_000);
}

async function runTaskAction(action, taskId) {
  if (action === "cancel" && !await confirmAction({ title: "取消任务", message: "确认取消这个仍在运行的任务吗？", confirmLabel: "取消任务" })) return;
  if (action === "rerun" && !await confirmAction({ title: "强制重跑", message: "将使用缓存的原始请求重新创建任务，不会再次扣除群友额度。", confirmLabel: "创建重跑任务", danger: false })) return;
  const response = await bridge.apiPost("generation_task", { action, id: taskId, allow_fallback: true });
  if (!response?.success) throw new Error(response?.message || "任务操作失败");
  showToast(response.message || "任务已更新");
  await loadTasks();
  startTaskPolling();
}

function renderStudioChannelOptions() {
  const current = byId("studio-channel")?.value || "";
  const channels = state.config?.channels || [];
  const target = byId("studio-channel");
  if (!target) return;
  target.innerHTML = '<option value="">自动回退</option>' + channels.filter((item) => item.enabled).map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name || item.id)}</option>`).join("");
  if ([...target.options].some((option) => option.value === current)) target.value = current;
}

async function loadStudioPreview(image) {
  const slot = String(image.dataset.studioPreviewSlot || "");
  const id = String(image.dataset.studioPreviewId || "");
  const key = `${slot}:${id}`;
  if (!slot || !id || image.dataset.previewLoading === "true") return;
  image.dataset.previewLoading = "true";
  try {
    let preview = state.studioPreviewCache.get(key);
    if (!preview) {
      const response = await bridge.apiGet("studio_asset", { slot, id });
      if (!response?.success || !response.preview) throw new Error(response?.message || "工作台预览不可用");
      preview = response.preview;
      setBoundedCache(state.studioPreviewCache, key, preview, 80);
    }
    if (image.isConnected) image.src = preview;
  } catch (error) {
    image.closest(".studio-asset")?.classList.add("failed");
    console.warn(error);
  } finally {
    delete image.dataset.previewLoading;
    image.closest(".studio-asset")?.classList.remove("loading");
  }
}

function queueStudioPreviews() {
  studioPreviewObserver?.disconnect();
  const images = [...document.querySelectorAll("img[data-studio-preview-id]")];
  if (!("IntersectionObserver" in window)) {
    images.forEach((image) => { void loadStudioPreview(image); });
    return;
  }
  studioPreviewObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      studioPreviewObserver.unobserve(entry.target);
      void loadStudioPreview(entry.target);
    });
  }, { rootMargin: "180px" });
  images.forEach((image) => studioPreviewObserver.observe(image));
}

function renderStudio() {
  const target = byId("studio-slots");
  if (!target) return;
  const slots = Array.isArray(state.studio?.slots) ? state.studio.slots : [];
  if (!slots.length) {
    target.innerHTML = '<p class="empty">工作台槽位尚未初始化。</p>';
    return;
  }
  target.innerHTML = slots.map((slot) => {
    const items = Array.isArray(slot.items) ? slot.items : [];
    return `<article class="studio-slot" data-studio-slot="${escapeHtml(slot.id)}">
      <header><div><strong>${escapeHtml(slot.label || slot.id)}</strong><small>${items.length} / 32</small></div><div><label class="upload-action studio-upload-action">上传<input type="file" accept="image/*" multiple data-studio-upload="${escapeHtml(slot.id)}" /></label><button class="studio-clear-button" type="button" data-studio-clear="${escapeHtml(slot.id)}" ${items.length ? "" : "disabled"}>清空</button></div></header>
      <div class="studio-asset-grid">${items.map((item) => {
        const key = `${slot.id}:${item.id}`;
        const selected = state.studioSelections.has(key);
        return `<figure class="studio-asset loading${selected ? " selected" : ""}"><label><input type="checkbox" data-studio-select="${escapeHtml(key)}" ${selected ? "checked" : ""} /><img data-studio-preview-slot="${escapeHtml(slot.id)}" data-studio-preview-id="${escapeHtml(item.id)}" alt="${escapeHtml(item.label || slot.label)}" loading="lazy" decoding="async" /><span>${escapeHtml(item.label || slot.label)}</span></label><button type="button" data-studio-delete="${escapeHtml(item.id)}" data-studio-delete-slot="${escapeHtml(slot.id)}" aria-label="删除工作台图片">×</button></figure>`;
      }).join("") || '<p class="empty">暂无素材</p>'}</div>
    </article>`;
  }).join("");
  queueStudioPreviews();
}

async function loadStudio() {
  const response = await bridge.apiGet("studio");
  if (!response?.success) throw new Error(response?.message || "工作台素材读取失败");
  state.studio = response.studio || { slots: [], order: [] };
  const validKeys = new Set();
  (state.studio.slots || []).forEach((slot) => (slot.items || []).forEach((item) => validKeys.add(`${slot.id}:${item.id}`)));
  state.studioSelections = new Set([...state.studioSelections].filter((key) => validKeys.has(key)));
  for (const key of state.studioPreviewCache.keys()) {
    if (!validKeys.has(key)) state.studioPreviewCache.delete(key);
  }
  renderStudio();
}

async function uploadStudioAssets(files, slot) {
  for (const file of [...files]) {
    const dataUrl = await readFile(file);
    const response = await bridge.apiPost("studio", { action: "upload", slot, label: file.name.replace(/\.[^.]+$/, ""), data_url: dataUrl });
    if (!response?.success) throw new Error(response?.message || "工作台图片上传失败");
  }
  showToast("工作台素材已上传");
  await loadStudio();
}

async function deleteStudioAsset(slot, id) {
  if (!await confirmAction({ title: "删除工作台素材", message: "确认删除这张工作台参考图吗？", confirmLabel: "删除素材" })) return;
  const response = await bridge.apiPost("studio", { action: "delete", slot, id });
  if (!response?.success) throw new Error(response?.message || "工作台素材删除失败");
  state.studioSelections.delete(`${slot}:${id}`);
  showToast(response.message || "工作台素材已删除");
  await loadStudio();
}

async function clearStudioSlot(slot) {
  if (!await confirmAction({ title: "清空工作台槽位", message: "确认删除这个槽位中的全部参考图吗？", confirmLabel: "清空槽位" })) return;
  const response = await bridge.apiPost("studio", { action: "clear", slot });
  if (!response?.success) throw new Error(response?.message || "工作台槽位清空失败");
  state.studioSelections = new Set([...state.studioSelections].filter((key) => !key.startsWith(`${slot}:`)));
  showToast(response.message || "工作台槽位已清空");
  await loadStudio();
}

async function addHistoryImageToStudio(recordId) {
  const response = await bridge.apiPost("studio", { action: "import_record", slot: "identity", record_id: recordId, label: "成功记录" });
  if (!response?.success) throw new Error(response?.message || "加入工作台失败");
  showToast("已加入图像工作台的身份槽");
  await loadStudio();
}

async function createStudioGeneration() {
  const prompt = value("studio-prompt").trim();
  if (!prompt) throw new Error("请先填写试画提示词");
  const selections = [...state.studioSelections].map((key) => {
    const [slot, id] = key.split(":", 2);
    return { slot, id };
  });
  const button = byId("studio-generate");
  button.disabled = true;
  byId("studio-run-state").textContent = "正在创建任务…";
  try {
    const response = await bridge.apiPost("studio_generate", {
      prompt,
      selections,
      mode: value("studio-mode", "auto"),
      channel_id: value("studio-channel"),
      model: value("studio-model").trim(),
      aspect_ratio: value("studio-aspect", "1:1"),
      resolution: value("studio-resolution", "1K"),
      allow_fallback: checked("studio-fallback"),
      negative_prompt: value("studio-negative").trim(),
    });
    if (!response?.success) throw new Error(response?.message || "真实试画任务创建失败");
    const taskId = String(response.task?.id || "");
    byId("studio-run-state").dataset.taskId = taskId;
    byId("studio-run-state").textContent = taskId ? `任务 ${taskId.slice(0, 8)} 已创建` : "任务已创建";
    showToast(response.message || "真实试画任务已创建");
    state.taskStatus = "all";
    byId("task-status-filter").value = "all";
    await loadTasks();
    startTaskPolling();
  } finally {
    button.disabled = false;
  }
}

function renderPersonaState() {
  const personaState = state.personaState || {};
  byId("persona-state-outfit").value = personaState.outfit || "";
  byId("persona-state-mood").value = personaState.mood || "";
  const periodLabels = { morning: "早晨", day: "白天", evening: "傍晚", night: "夜间" };
  byId("persona-state-period").textContent = personaState.date
    ? `${personaState.date} · ${periodLabels[personaState.period] || personaState.period || "当前时段"}`
    : "尚未读取";
  byId("persona-state-period-prompt").textContent = personaState.period_prompt || "";
}

async function updatePersonaState(action) {
  const body = action === "refresh" ? { action } : {
    action: "update",
    outfit: value("persona-state-outfit").trim(),
    mood: value("persona-state-mood").trim(),
  };
  const response = await bridge.apiPost("persona_state", body);
  if (!response?.success) throw new Error(response?.message || "今日人设状态更新失败");
  state.personaState = response.state || {};
  renderPersonaState();
  showToast(response.message || "今日人设状态已更新");
}

async function exportChannels() {
  const response = await bridge.apiGet("channels_export");
  if (!response?.success) throw new Error(response?.message || "渠道导出失败");
  const url = URL.createObjectURL(new Blob([JSON.stringify(response.document, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = "linghui_channels.json";
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("已导出保存的渠道配置（含 API Key）");
}

async function importChannels(file) {
  if (!file) return;
  if (file.size > 1024 * 1024) throw new Error("渠道文件不能超过 1 MB");
  let document;
  try { document = JSON.parse(await file.text()); }
  catch { throw new Error("渠道文件不是有效 JSON"); }
  const response = await bridge.apiPost("channels_import", { document });
  if (!response?.success) throw new Error(response?.message || "渠道导入失败");
  await loadConfig(); await loadRouteHealth();
  showToast(response.message || "渠道导入完成");
}

async function exportConfig() {
  if (typeof bridge.download === "function") {
    await bridge.download("config_export", { download: "1" }, "linghui_studio_config.json");
    return;
  }
  const response = await fetch(`${PLUGIN_API_BASE}/config_export?download=1`, { credentials: "same-origin" });
  if (!response.ok) throw new Error("配置导出失败");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "linghui_studio_config.json";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function renderConfigImportPreview(response) {
  const target = byId("config-import-preview-result");
  const preflight = Array.isArray(response.channel_preflight) ? response.channel_preflight : [];
  const changed = Array.isArray(response.changed_keys) ? response.changed_keys : [];
  target.innerHTML = `<div class="config-preview-summary"><strong>${escapeHtml(response.message || "导入预览")}</strong><span>${changed.length ? escapeHtml(changed.join("、")) : "没有配置变化"}</span></div>${preflight.length ? `<div class="config-preflight-list">${preflight.map((channel) => `<span class="${channel.ready ? "ready" : "warning"}"><b>${escapeHtml(channel.name || channel.id)}</b>${channel.ready ? "配置完整" : escapeHtml((channel.issues || []).join("、"))}</span>`).join("")}</div>` : ""}`;
}

async function importConfig(action) {
  const text = value("config-import-json").trim();
  if (!text) throw new Error("请粘贴要导入的配置 JSON");
  let documentValue;
  try { documentValue = JSON.parse(text); } catch { throw new Error("配置 JSON 格式不正确"); }
  if (action === "apply" && !await confirmAction({ title: "导入配置", message: "确认应用预览中的配置变化吗？API Key 占位符会保留本机已有密钥，失败时自动回滚。", confirmLabel: "应用配置", danger: false })) return;
  const response = await bridge.apiPost("config_import", { action, document: documentValue });
  if (!response?.success) throw new Error(response?.message || "配置导入失败");
  renderConfigImportPreview(response);
  showToast(response.message || "配置导入完成");
  if (action === "apply") await loadConfig();
}

function setListValue(id, items) { byId(id).value = (items || []).join("\n"); }

function hydrateFields() {
  const config = state.config;
  if (!config) return;
  const permissions = config.permissions || {};
  const usage = config.usage || {};
  const tools = config.prompt_tools || {};
  const persona = config.persona || {};
  const settings = config.settings || {};
  const commands = config.commands || {};
  const routePolicy = config.route_policy || {};
  const tasks = config.tasks || {};
  byId("group-access-mode").value = permissions.group_access_mode || "whitelist";
  byId("allow-private").checked = bool(permissions.allow_private_messages);
  byId("admins-unlimited").checked = bool(permissions.admins_unlimited);
  ["allowed-users", "blocked-users", "group-whitelist", "group-blacklist", "unlimited-users", "unlimited-groups"].forEach((id, index) => setListValue(id, [permissions.allowed_users, permissions.blocked_users, permissions.group_whitelist, permissions.group_blacklist, permissions.unlimited_users, permissions.unlimited_groups][index]));
  byId("enable-user-limit").checked = bool(usage.enable_user_limit);
  byId("global-total-limit").value = usage.global_total_limit ?? -1;
  byId("enable-group-limit").checked = bool(usage.enable_group_limit);
  byId("enable-checkin").checked = bool(usage.enable_checkin);
  byId("enable-random-checkin").checked = bool(usage.enable_random_checkin);
  byId("checkin-fixed").value = usage.checkin_fixed_reward ?? 3;
  byId("checkin-max").value = usage.checkin_random_reward_max ?? 5;
  byId("enable-translation").checked = bool(tools.enable_prompt_translation);
  byId("enable-optimization").checked = bool(tools.enable_prompt_optimization);
  byId("processor-base-url").value = tools.prompt_processor_base_url || "";
  byId("processor-api-key").placeholder = tools.prompt_processor_api_key_masked ? `已配置：${tools.prompt_processor_api_key_masked}` : "仅在要替换时填写";
  byId("clear-processor-api-key").checked = false;
  byId("translation-model").value = tools.prompt_translation_model || "";
  byId("optimization-model").value = tools.prompt_optimization_model || "";
  byId("processor-timeout").value = tools.prompt_processor_timeout ?? 30;
  byId("translation-system").value = tools.prompt_translation_system_prompt || "";
  byId("optimization-system").value = tools.prompt_optimization_system_prompt || "";
  byId("custom-negative-prompt").value = tools.custom_drawing_negative_prompt || "";
  byId("enable-persona").checked = bool(settings.enable_persona_mode);
  byId("command-namespace").value = commands.namespace || "";
  byId("enable-direct-commands").checked = bool(commands.enable_direct_commands);
  byId("persona-name").value = persona.name || "";
  byId("persona-description").value = persona.description || "";
  byId("persona-default-outfit").value = persona.default_outfit || "";
  byId("persona-style").value = persona.photo_style || "";
  byId("persona-negative-prompt").value = persona.negative_prompt || "";
  byId("persona-keywords").value = (persona.trigger_keywords || []).join(", ");
  byId("persona-default-prompt").value = persona.default_prompt || "";
  byId("persona-scene-prompts").value = (persona.scene_prompts || []).join("\n");
  byId("persona-character-type").value = persona.character_type || "auto";
  byId("persona-daily-enabled").checked = bool(persona.enable_daily_state);
  byId("persona-outfit-mode").value = persona.outfit_mode || "llm";
  byId("persona-expression-mode").value = persona.expression_mode || "context";
  byId("persona-expression-history").value = persona.expression_history ?? 3;
  byId("persona-daily-outfits").value = (persona.daily_outfits || []).join("\n");
  byId("persona-daily-moods").value = (persona.daily_moods || []).join("\n");
  byId("persona-time-periods").value = (persona.time_period_prompts || []).join("\n");
  state.personaState = persona.daily_state || {};
  byId("qq-image-delivery-mode").value = settings.qq_image_delivery_mode || "auto";
  byId("qq-image-delivery-max-mb").value = settings.qq_image_delivery_max_mb ?? 2;
  byId("qq-image-delivery-max-edge").value = settings.qq_image_delivery_max_edge ?? 4096;
  byId("qq-image-delivery-jpeg-quality").value = settings.qq_image_delivery_jpeg_quality ?? 95;
  byId("qq-image-send-concurrency").value = settings.qq_image_send_concurrency ?? 1;
  byId("generation-cache-retention").value = settings.generation_cache_retention_days ?? 7;
  byId("show-model-info").checked = bool(settings.show_model_info);
  byId("debug-mode").checked = bool(settings.debug_mode);
  byId("requester-tag-mode").value = settings.requester_tag_mode || "name";
  byId("enable-preset-refs").checked = bool(settings.enable_preset_ref_images);
  byId("route-failure-threshold").value = routePolicy.failure_threshold ?? 3;
  byId("route-cooldown-seconds").value = routePolicy.cooldown_seconds ?? 90;
  byId("route-key-retry-count").value = routePolicy.key_retry_count ?? 1;
  byId("command-image-cooldown").value = settings.command_cooldown_seconds ?? 0;
  byId("fallback-on-safety-error").checked = bool(routePolicy.fallback_on_safety_error);
  byId("enable-session-model-override").checked = bool(routePolicy.enable_session_model_override);
  byId("enable-session-channel-override").checked = bool(routePolicy.enable_session_channel_override);
  byId("session-override-ttl").value = routePolicy.session_override_ttl_minutes ?? 720;
  byId("batch-failure-policy").value = tasks.batch_failure_policy || "skip";
  byId("batch-max-skips").value = tasks.batch_max_skips ?? 3;
  renderChannels();
  renderPersonaChannels(settings.persona_channel_ids || []);
  renderPresets();
  renderPersonaImages();
  renderPresetReferenceManager();
  state.routeHealth = config.route_health || { channels: [] };
  state.studio = config.studio || { slots: [], order: [] };
  renderRouteHealth();
  renderStudio();
  renderPersonaState();
  renderStudioChannelOptions();
}

function personaChannelCandidates(channels = state.config?.channels || []) {
  return channels.filter((channel) => channel.enabled !== false && channel.reference_image_enabled !== false);
}

function renderPersonaChannels(selected = selectedPresetChannels(byId("persona-channel-picker"))) {
  byId("persona-channel-picker").innerHTML = presetChannelPicker(personaChannelCandidates(readChannels()), selected);
}

function updatePersonaChannelPicker(event) {
  if (event.type === "click" && !event.target.closest?.("[data-preset-channel-move]")) return;
  if (handlePresetChannelPickerEvent(event, personaChannelCandidates(readChannels()))) setSaveState("自拍渠道有未保存修改");
}

function imageTiles(images, preset) {
  if (!images?.length) return '<p class="empty">暂无参考图。</p>';
  return images.map((url, index) => {
    const source = typeof url === "string" ? url : "";
    const failed = !source;
    const preview = source
      ? `<img src="${escapeHtml(source)}" alt="参考图 ${index + 1}" loading="lazy" />`
      : "";
    const referenceAttrs = `data-reference-view="${escapeHtml(preset)}" data-index="${index}"`;
    return `<div class="image-tile${failed ? " failed" : ""}">${preview}<button type="button" class="reference-image-view" ${referenceAttrs} title="点击查看大图" aria-label="查看${preset === "_persona_" ? "人设" : "预设"}参考图 ${index + 1} 大图"></button><span class="image-index">${index + 1}</span><span class="image-failure">预览不可用</span><div class="reference-image-actions"><button type="button" ${referenceAttrs}>查看</button><button type="button" data-reference-download="${escapeHtml(preset)}" data-index="${index}">下载</button></div><button type="button" data-delete-reference="${escapeHtml(preset)}" data-index="${index}" title="删除参考图" aria-label="删除参考图">×</button></div>`;
  }).join("");
}

function renderPersonaImages() {
  byId("persona-images").innerHTML = imageTiles(state.config?.persona?.reference_images || [], "_persona_");
}

function presetReferenceImages(preset) {
  return (state.config?.references?.items || []).find((entry) => entry.preset === preset)?.images || [];
}

function renderPresetReferenceManager() {
  const preset = state.activePresetReferences;
  if (!preset) return;
  const images = presetReferenceImages(preset);
  byId("preset-reference-title").textContent = `${preset} · 参考图`;
  byId("preset-reference-help").textContent = images.length
    ? `已绑定 ${images.length} 张。调用预设时会先发送这些图，再发送本次附带的图片。`
    : "还没有绑定参考图。调用预设时，绑定图会排在本次附带的图片之前。";
  byId("preset-reference-clear").dataset.clearRef = preset;
  byId("preset-reference-images").innerHTML = imageTiles(images, preset);
  setPresetReferenceBusy(state.presetReferenceBusy);
}

function setPresetReferenceBusy(busy) {
  state.presetReferenceBusy = Boolean(busy);
  const dialog = byId("preset-reference-dialog");
  if (!dialog) return;
  dialog.dataset.busy = String(state.presetReferenceBusy);
  dialog.querySelectorAll("button, input").forEach((control) => { control.disabled = state.presetReferenceBusy; });
}

function openPresetReferenceManager(preset) {
  const entry = (state.config?.presets || []).find((item) => (item.original_name || item.name) === preset);
  if (!entry) {
    showToast("预设已不存在，请刷新页面后重试。", true);
    return;
  }
  if (String(entry.name || "").trim() !== preset) {
    showToast("请先保存预设名称，再管理它的参考图。", true);
    return;
  }
  state.activePresetReferences = preset;
  byId("preset-reference-upload").value = "";
  renderPresetReferenceManager();
  byId("preset-reference-dialog").showModal();
}

function buildPayload() {
  const clearProcessorApiKey = checked("clear-processor-api-key");
  return {
    settings: {
      persona_channel_ids: selectedPresetChannels(byId("persona-channel-picker")),
      qq_image_delivery_mode: value("qq-image-delivery-mode"),
      qq_image_delivery_max_mb: Number(value("qq-image-delivery-max-mb")),
      qq_image_delivery_max_edge: Number(value("qq-image-delivery-max-edge")),
      qq_image_delivery_jpeg_quality: Number(value("qq-image-delivery-jpeg-quality")),
      qq_image_send_concurrency: Number(value("qq-image-send-concurrency")),
      command_cooldown_seconds: Math.max(0, Math.min(3600, Number(value("command-image-cooldown")) || 0)),
      generation_cache_retention_days: Number(value("generation-cache-retention")) || 7,
      show_model_info: checked("show-model-info"),
      debug_mode: checked("debug-mode"),
      requester_tag_mode: value("requester-tag-mode"),
      enable_preset_ref_images: checked("enable-preset-refs"),
      enable_persona_mode: checked("enable-persona"),
    },
    channels: readChannels(),
    active_drawing_channel: value("active-channel"),
    reference_image_drawing_channel: value("reference-image-channel"),
    commands: {
      namespace: value("command-namespace").trim(),
      enable_direct_commands: checked("enable-direct-commands"),
    },
    permissions: {
      group_access_mode: value("group-access-mode"),
      allow_private_messages: checked("allow-private"),
      admins_unlimited: checked("admins-unlimited"),
      allowed_users: idsFromText(value("allowed-users")),
      blocked_users: idsFromText(value("blocked-users")),
      group_whitelist: idsFromText(value("group-whitelist")),
      group_blacklist: idsFromText(value("group-blacklist")),
      unlimited_users: idsFromText(value("unlimited-users")),
      unlimited_groups: idsFromText(value("unlimited-groups")),
    },
    usage: {
      global_total_limit: Number(value("global-total-limit")),
      enable_user_limit: checked("enable-user-limit"),
      enable_group_limit: checked("enable-group-limit"),
      enable_checkin: checked("enable-checkin"),
      enable_random_checkin: checked("enable-random-checkin"),
      checkin_fixed_reward: Number(value("checkin-fixed")) || 0,
      checkin_random_reward_max: Number(value("checkin-max")) || 1,
    },
    prompt_tools: {
      enable_prompt_translation: checked("enable-translation"),
      enable_prompt_optimization: checked("enable-optimization"),
      prompt_processor_base_url: value("processor-base-url").trim(),
      prompt_processor_api_key: clearProcessorApiKey ? "" : value("processor-api-key").trim(),
      clear_prompt_processor_api_key: clearProcessorApiKey,
      prompt_translation_model: value("translation-model").trim(),
      prompt_optimization_model: value("optimization-model").trim(),
      prompt_processor_timeout: Number(value("processor-timeout")) || 30,
      prompt_translation_system_prompt: value("translation-system").trim(),
      prompt_optimization_system_prompt: value("optimization-system").trim(),
      custom_drawing_negative_prompt: value("custom-negative-prompt").trim(),
    },
    persona: {
      name: value("persona-name").trim(),
      description: value("persona-description").trim(),
      default_outfit: value("persona-default-outfit").trim(),
      photo_style: value("persona-style").trim(),
      negative_prompt: value("persona-negative-prompt").trim(),
      trigger_keywords: idsFromText(value("persona-keywords")),
      default_prompt: value("persona-default-prompt").trim(),
      scene_prompts: linesFromText(value("persona-scene-prompts")),
      character_type: value("persona-character-type", "auto"),
      enable_daily_state: checked("persona-daily-enabled"),
      outfit_mode: value("persona-outfit-mode", "llm"),
      expression_mode: value("persona-expression-mode", "context"),
      expression_history: Math.max(0, Math.min(10, Number(value("persona-expression-history")) || 0)),
      daily_outfits: linesFromText(value("persona-daily-outfits")),
      daily_moods: linesFromText(value("persona-daily-moods")),
      time_period_prompts: linesFromText(value("persona-time-periods")),
    },
    route_policy: {
      failure_threshold: Number(value("route-failure-threshold")) || 0,
      cooldown_seconds: Number(value("route-cooldown-seconds")) || 0,
      key_retry_count: Number(value("route-key-retry-count")) || 0,
      fallback_on_safety_error: checked("fallback-on-safety-error"),
      enable_session_model_override: checked("enable-session-model-override"),
      enable_session_channel_override: checked("enable-session-channel-override"),
      session_override_ttl_minutes: Number(value("session-override-ttl")) || 0,
    },
    tasks: {
      batch_failure_policy: value("batch-failure-policy", "skip"),
      batch_max_skips: Number(value("batch-max-skips")) || 0,
    },
    presets: readPresets(),
  };
}

async function loadUsage() {
  const response = await bridge.apiGet("get_usage");
  if (!response?.success) throw new Error(response?.message || "无法读取用量");
  state.usage = response;
  const total = response.global_quota;
  byId("global-quota-status").textContent = total
    ? `所有会话合计已用 ${total.used} 次；${total.enabled ? `上限 ${total.limit} 次，剩余 ${total.remaining} 次` : "总次数不限"}。`
    : "";
  renderOverview();
  renderCreditTable();
  void loadOverviewRecent(true);
}

async function loadGenerationHistory(offset = 0, force = false) {
  const safeOffset = Math.max(0, Number(offset) || 0);
  const cacheKey = historyCacheKey(safeOffset);
  const cached = state.historyCache.get(cacheKey);
  let response = cached?.response;
  if (force || !response || Date.now() - cached.loadedAt > HISTORY_CACHE_TTL_MS) {
    response = await bridge.apiGet("generation_history", {
      limit: HISTORY_PAGE_SIZE,
      offset: safeOffset,
      favorite_only: state.historyFavoriteOnly ? "1" : "0",
      mode: state.historyMode,
      group_id: state.historyGroupId,
      user_id: state.historyUserId,
    });
    if (response?.success) {
      state.historyCache.set(cacheKey, { response, loadedAt: Date.now() });
    }
  }
  if (!response?.success) throw new Error(response?.message || "无法读取成功记录");
  state.history = response;
  renderGenerationHistory();
}

async function updateGenerationRecord(action, id, nextValue) {
  const response = await bridge.apiPost("generation_record", {
    action,
    id,
    value: nextValue,
  });
  if (!response?.success) throw new Error(response?.message || "成功记录操作失败");
  showToast(response.message || "成功记录已更新");
  const mustRestartFavoritePage = state.historyFavoriteOnly && action === "favorite" && !nextValue;
  invalidateGenerationHistoryCache();
  await loadGenerationHistory(mustRestartFavoritePage ? 0 : (state.history?.pagination?.offset || 0));
}

async function downloadReferenceImage(preset, index) {
  const imageIndex = Number(index);
  if (!preset || !Number.isInteger(imageIndex) || imageIndex < 0) throw new Error("缺少参考图信息");
  const params = { preset, index: imageIndex };
  const fallbackName = `linghui_${preset === "_persona_" ? "persona" : "reference"}_${imageIndex + 1}`;
  if (typeof bridge.download === "function") {
    await bridge.download("reference_download", params, fallbackName);
    return;
  }
  const response = await fetch(`${PLUGIN_API_BASE}/reference_download?${new URLSearchParams(params)}`, { credentials: "same-origin" });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload?.message || "参考图下载失败");
  }
  const image = await response.blob();
  if (!image.size) throw new Error("参考图文件为空");
  const header = response.headers.get("content-disposition") || "";
  const filename = /filename="?([^";]+)"?/i.exec(header)?.[1] || fallbackName;
  const url = URL.createObjectURL(image);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function downloadGenerationImage(id) {
  const recordId = String(id || "").trim();
  if (!recordId) throw new Error("缺少成功记录 ID");
  if (typeof bridge.download === "function") {
    await bridge.download("generation_download", { id: recordId }, `linghui_${recordId}`);
    return;
  }
  const response = await fetch(`${PLUGIN_API_BASE}/generation_download?id=${encodeURIComponent(recordId)}`, {
    credentials: "same-origin",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload?.message || "原图下载失败");
  }
  const image = await response.blob();
  if (!image.size) throw new Error("原图缓存为空");
  const header = response.headers.get("content-disposition") || "";
  const matchedName = /filename="?([^";]+)"?/i.exec(header);
  const filename = matchedName?.[1] || `linghui_${recordId}.png`;
  const url = URL.createObjectURL(image);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function downloadGenerationSource(id, index) {
  const recordId = String(id || "").trim();
  const sourceIndex = Number(index || 0);
  if (!recordId || !Number.isInteger(sourceIndex) || sourceIndex < 1) throw new Error("缺少输入原图信息");
  const params = { id: recordId, index: sourceIndex };
  if (typeof bridge.download === "function") {
    await bridge.download("generation_source_download", params, `linghui_${recordId}_source_${sourceIndex}`);
    return;
  }
  const query = new URLSearchParams(params).toString();
  const response = await fetch(`${PLUGIN_API_BASE}/generation_source_download?${query}`, { credentials: "same-origin" });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload?.message || "输入原图下载失败");
  }
  const blob = await response.blob();
  if (!blob.size) throw new Error("输入原图缓存为空");
  const header = response.headers.get("content-disposition") || "";
  const matchedName = /filename="?([^";]+)"?/i.exec(header);
  const filename = matchedName?.[1] || `linghui_${recordId}_source_${sourceIndex}.png`;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function deleteGenerationRecord(id) {
  if (!await confirmAction({
    title: "删除成功记录",
    message: "确认删除这条成功记录吗？即使已收藏或锁定，手动删除也会移除图片和提示词。",
    confirmLabel: "删除记录",
  })) return;
  const response = await bridge.apiPost("generation_record", { action: "delete", id });
  if (!response?.success) throw new Error(response?.message || "删除成功记录失败");
  showToast(response.message || "成功记录已删除");
  state.generationPreviewCache.delete(String(id || ""));
  state.generationPromptCache.delete(String(id || ""));
  state.generationSourceCache.delete(String(id || ""));
  for (const key of state.generationSourcePreviewCache.keys()) {
    if (key.startsWith(`${String(id || "")}:`)) state.generationSourcePreviewCache.delete(key);
  }
  invalidateGenerationHistoryCache();
  await loadGenerationHistory(0);
}

function historyRetentionDays() {
  const fromHistory = Number(state.history?.retention_days);
  if (Number.isFinite(fromHistory) && fromHistory > 0) return Math.round(fromHistory);
  const fromConfig = Number(state.config?.generation_cache_retention_days);
  if (Number.isFinite(fromConfig) && fromConfig > 0) return Math.round(fromConfig);
  return 7;
}

async function cleanupGenerationHistory() {
  const retentionDays = historyRetentionDays();
  if (!await confirmAction({
    title: "清理过期缓存",
    message: `只清理生成时间超过 ${retentionDays} 天、且未收藏未锁定的记录，外加没有记录对应的遗留文件。如果暂时没有到期内容，这次点击不会删除任何东西。`,
    confirmLabel: "清理缓存",
  })) return;
  const response = await bridge.apiPost("generation_record", { action: "cleanup" });
  if (!response?.success) throw new Error(response?.message || "清理缓存失败");
  showToast(response.message || "过期缓存已清理");
  if (!Number(response.result?.removed_total)) return;
  state.generationPreviewCache.clear();
  state.generationPromptCache.clear();
  state.generationSourceCache.clear();
  state.generationSourcePreviewCache.clear();
  invalidateGenerationHistoryCache();
  await loadGenerationHistory(0);
}

async function purgeGenerationHistory() {
  const summary = state.history?.summary || {};
  const protectedRecords = Math.max(0, Number(summary.protected) || 0);
  const removable = Math.max(0, (Number(summary.total) || 0) - protectedRecords);
  if (removable <= 0) {
    showToast(protectedRecords > 0 ? "现有记录都已收藏或锁定，没有可清空的内容" : "现在没有成功记录，无需清空");
    return;
  }
  const filtered = Boolean(state.historyGroupId || state.historyUserId || (state.historyMode && state.historyMode !== "all"));
  const message = [
    `会删除全部 ${removable} 条未收藏、未锁定的记录，连同它们的结果图和输入原图。`,
    protectedRecords > 0 ? `已收藏或锁定的 ${protectedRecords} 条会完整保留。` : "",
    filtered ? "当前筛选不影响清空范围，所有会话的未收藏记录都会被删除。" : "",
    "该操作不可撤销。",
  ].filter(Boolean).join("");
  if (!await confirmAction({
    title: "清空未收藏记录",
    message,
    confirmLabel: `清空 ${removable} 条`,
  })) return;
  const response = await bridge.apiPost("generation_record", { action: "purge_unprotected", confirm: true });
  if (!response?.success) throw new Error(response?.message || "清空未收藏记录失败");
  showToast(response.message || "未收藏记录已清空");
  state.generationPreviewCache.clear();
  state.generationPromptCache.clear();
  state.generationSourceCache.clear();
  state.generationSourcePreviewCache.clear();
  invalidateGenerationHistoryCache();
  await loadGenerationHistory(0);
}

async function loadConfig() {
  setSaveState("正在加载...");
  invalidateGenerationHistoryCache();
  const response = await bridge.apiGet("get_config");
  if (!response?.success) throw new Error(response?.message || "无法读取配置");
  state.config = response;
  setTheme(THEME_VALUES.has(response.dashboard_theme) ? response.dashboard_theme : storedTheme());
  setDensity(DENSITY_VALUES.has(response.dashboard_density) ? response.dashboard_density : storedDensity(), false);
  hydrateFields();
  await loadUsage();
  setSaveState("配置已加载");
}

async function saveConfig() {
  setSaveState("正在保存...");
  const response = await bridge.apiPost("save_config", buildPayload());
  if (!response?.success) throw new Error(response?.message || "保存失败");
  showToast("配置已保存");
  await loadConfig();
}

async function updateCredit(reset = false) {
  const id = value("credit-id").trim();
  if (!id) { showToast("请填写 ID 或群号", true); return; }
  if (reset && !await confirmAction({
    title: "重置额度",
    message: `确认重置 ${id} 的额度和签到状态吗？`,
    confirmLabel: "重置额度",
  })) return;
  const endpoint = reset ? "reset_credit" : "adjust_credit";
  const body = { kind: value("credit-kind"), id, amount: Number(value("credit-amount")) || 1 };
  const response = await bridge.apiPost(endpoint, body);
  if (!response?.success) throw new Error(response?.message || "额度操作失败");
  showToast(response.message || "额度已更新");
  await loadUsage();
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    if (file.size > 10 * 1024 * 1024) { reject(new Error(`${file.name} 超过 10 MB`)); return; }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function uploadReferences(files, preset) {
  if (!preset) { showToast("请先选择预设", true); return; }
  const selected = [...files];
  if (!selected.length) return;
  let uploaded = 0;
  try {
    for (const file of selected) {
      const dataUrl = await readFile(file);
      const response = await bridge.apiPost("reference", { action: "upload", preset, data_url: dataUrl });
      if (!response?.success) throw new Error(response?.message || "上传失败");
      uploaded += 1;
    }
  } catch (error) {
    if (uploaded) await refreshReferenceData();
    throw new Error(uploaded
      ? `已上传 ${uploaded} 张；后续图片失败：${error.message || "请重试。"}`
      : (error.message || "上传失败"));
  }
  showToast("参考图已上传");
  await refreshReferenceData();
}

async function deleteReference(preset, index) {
  if (!preset || !await confirmAction({
    title: "删除参考图",
    message: "确认删除这张参考图吗？删除后无法恢复。",
    confirmLabel: "删除图片",
  })) return;
  const lockDialog = byId("preset-reference-dialog").open && state.activePresetReferences === preset;
  if (lockDialog) setPresetReferenceBusy(true);
  try {
    const response = await bridge.apiPost("reference", { action: "delete", preset, index: Number(index) });
    if (!response?.success) throw new Error(response?.message || "删除失败");
    showToast("参考图已删除");
    await refreshReferenceData();
  } finally { if (lockDialog) setPresetReferenceBusy(false); }
}

async function clearReference(preset) {
  if (!preset || !await confirmAction({
    title: "清空参考图",
    message: "确认清空该集合中的全部参考图吗？删除后无法恢复。",
    confirmLabel: "清空全部",
  })) return;
  const lockDialog = byId("preset-reference-dialog").open && state.activePresetReferences === preset;
  if (lockDialog) setPresetReferenceBusy(true);
  try {
    const response = await bridge.apiPost("reference", { action: "clear", preset });
    if (!response?.success) throw new Error(response?.message || "清空失败");
    showToast(response.message || "参考图已清空");
    await refreshReferenceData();
  } finally { if (lockDialog) setPresetReferenceBusy(false); }
}

async function refreshReferenceData() {
  const response = await bridge.apiGet("get_config");
  if (!response?.success) throw new Error(response?.message || "参考图已更新，但页面刷新失败。");
  if (!state.config) return;
  state.config.references = response.references || { items: [], stats: {} };
  state.config.persona = {
    ...(state.config.persona || {}),
    reference_images: response.persona?.reference_images || [],
  };
  byId("metric-references").textContent = String(state.config.references.stats?.total_images || 0);
  syncPresetDrafts();
  renderPresets();
  renderPersonaImages();
  renderPresetReferenceManager();
}

function switchTab(tab) {
  const contentTab = tab === "favorites" || tab === "image-to-image" ? "history" : tab;
  if (contentTab !== "history") clearGenerationPreviewLoading();
  document.body.dataset.activeTab = tab;
  document.querySelectorAll(".nav-item").forEach((item) => {
    const selected = item.dataset.tab === tab;
    item.classList.toggle("active", selected);
    item.setAttribute("aria-selected", String(selected));
  });
  document.querySelectorAll(".tab-pane").forEach((pane) => pane.classList.toggle("active", pane.id === `tab-${contentTab}`));
  if (tab === "persona") renderPersonaChannels();
  const [title, subtitle] = titles[tab] || titles.overview;
  byId("page-title").textContent = title;
  byId("page-subtitle").textContent = subtitle;
  const breadcrumb = byId("status-breadcrumb");
  if (breadcrumb) breadcrumb.textContent = title;
  const workspace = byId("workspace");
  if (workspace) workspace.scrollTop = 0;
  if (["tasks", "studio"].includes(tab)) startTaskPolling();
  else stopTaskPolling();
  updateStatusBar();
}

document.addEventListener("click", async (event) => {
  try {
    const themeToggle = event.target.closest("#theme-menu-toggle");
    if (themeToggle) {
      setThemeMenuOpen(themeToggle.getAttribute("aria-expanded") !== "true");
      return;
    }
    if (!event.target.closest(".theme-control")) setThemeMenuOpen(false);
    const tab = event.target.closest("[data-tab]");
    if (tab) {
      const tabName = tab.dataset.tab;
      if (tabName === "favorites") {
        state.historyFavoriteOnly = true;
        state.historyMode = "all";
      }
      if (tabName === "history") {
        state.historyFavoriteOnly = false;
        state.historyMode = "text_to_image";
      }
      if (tabName === "image-to-image") {
        state.historyFavoriteOnly = false;
        state.historyMode = "image_to_image";
      }
      switchTab(tabName);
      if (["history", "image-to-image", "favorites"].includes(tabName)) await loadGenerationHistory(0);
      if (tabName === "tasks") await loadTasks();
      if (tabName === "studio") { await Promise.all([loadStudio(), loadTasks()]); }
      if (tabName === "channels") await Promise.all([loadRouteHealth(), loadSessionOverrides()]);
      return;
    }
    if (event.target.closest("#save-button")) { await saveConfig(); return; }
    if (event.target.closest("#reload-button")) { await loadConfig(); return; }
    if (event.target.closest("#density-toggle")) { await toggleDensity(); return; }
    const themeOption = event.target.closest("[data-theme-option]");
    if (themeOption) { await changeTheme(themeOption.dataset.themeOption); return; }
    if (event.target.closest("#refresh-usage")) { await loadUsage(); showToast("用量已刷新"); return; }
    if (event.target.closest("#route-health-refresh")) { await loadRouteHealth(); showToast("渠道健康状态已刷新"); return; }
    if (event.target.closest("#session-override-refresh")) { await loadSessionOverrides(); showToast("会话覆盖已刷新"); return; }
    if (event.target.closest("#session-override-clear-all")) { await clearAllSessionOverrides(); return; }
    const sessionClear = event.target.closest("[data-session-clear]");
    if (sessionClear) { await clearSessionOverride(sessionClear.dataset.sessionClear); return; }
    if (event.target.closest("#task-refresh")) { await loadTasks(); showToast("任务中心已刷新"); return; }
    if (event.target.closest("#task-cleanup")) {
      if (await confirmAction({ title: "整理任务缓存", message: "会清除超出保留期限的失败请求素材，不会删除成功记录中的收藏或锁定图片。", confirmLabel: "整理缓存" })) {
        const response = await bridge.apiPost("generation_task", { action: "cleanup" });
        if (!response?.success) throw new Error(response?.message || "任务缓存整理失败");
        showToast(response.message || "任务缓存已整理");
        await loadTasks();
      }
      return;
    }
    if (event.target.closest("#history-refresh")) { await loadGenerationHistory(state.history?.pagination?.offset || 0, true); showToast("成功记录已刷新"); return; }
    const historyModeButton = event.target.closest("[data-history-mode]");
    if (historyModeButton) {
      const nextMode = historyModeButton.dataset.historyMode;
      if (["all", "text_to_image", "image_to_image"].includes(nextMode)) {
        state.historyMode = nextMode;
        await loadGenerationHistory(0);
      }
      return;
    }
    if (event.target.closest("#history-cleanup")) { await cleanupGenerationHistory(); return; }
    if (event.target.closest("#history-purge")) { await purgeGenerationHistory(); return; }
    if (event.target.closest("#history-prev")) {
      const offset = Math.max(0, Number(state.history?.pagination?.offset) || 0);
      await loadGenerationHistory(Math.max(0, offset - HISTORY_PAGE_SIZE));
      return;
    }
    if (event.target.closest("#history-next")) {
      const offset = Math.max(0, Number(state.history?.pagination?.offset) || 0);
      await loadGenerationHistory(offset + HISTORY_PAGE_SIZE);
      return;
    }
    if (event.target.closest("#channels-export")) { await exportChannels(); return; }
    if (event.target.closest("#channels-import")) { byId("channels-import-file").click(); return; }
    if (event.target.closest("#add-channel")) {
      state.config.channels = readChannels();
      state.config.channels.push({ id: `channel_${state.config.channels.length + 1}`, enabled: true, fallback_enabled: true, interface_mode: "auto", timeout: 120 });
      renderChannels(); return;
    }
    const removeChannel = event.target.closest("[data-remove-channel]");
    if (removeChannel) {
      state.config.channels = readChannels();
      state.config.channels.splice(Number(removeChannel.dataset.removeChannel), 1);
      renderChannels(); return;
    }
    const refreshModels = event.target.closest("[data-refresh-channel-models]");
    if (refreshModels) { await refreshChannelModels(refreshModels.dataset.refreshChannelModels); return; }
    const presetChip = event.target.closest(".preset-chip[data-preset-source]");
    if (presetChip) {
      syncPresetDrafts();
      state.presetSource = presetChip.dataset.presetSource || "all";
      renderPresets();
      return;
    }
    if (event.target.closest("#add-preset")) {
      if (!state.config) { showToast("配置尚未加载，请刷新页面后重试。", true); return; }
      presetDialog.open();
      return;
    }
    const managePresetReferences = event.target.closest("[data-preset-reference-open]");
    if (managePresetReferences) {
      openPresetReferenceManager(managePresetReferences.dataset.presetReferenceOpen);
      return;
    }
    const movePresetChannel = event.target.closest("[data-preset-channel-move]");
    if (movePresetChannel && movePresetChannel.closest("#preset-list")) {
      const row = movePresetChannel.closest(".preset-row");
      if (handlePresetChannelPickerEvent(event, state.config?.channels || [])) updatePresetRowDraft(row);
      return;
    }
    const removePreset = event.target.closest("[data-remove-preset]");
    if (removePreset) {
      syncPresetDrafts();
      state.config.presets.splice(Number(removePreset.dataset.removePreset), 1); renderPresets(); return;
    }
    if (event.target.closest("#credit-add")) { await updateCredit(false); return; }
    if (event.target.closest("#credit-reset")) { await updateCredit(true); return; }
    const deleteButton = event.target.closest("[data-delete-reference]");
    if (deleteButton) { await deleteReference(deleteButton.dataset.deleteReference, deleteButton.dataset.index); return; }
    const clearButton = event.target.closest("[data-clear-ref]");
    if (clearButton) { await clearReference(clearButton.dataset.clearRef); return; }
    const referenceViewerButton = event.target.closest("[data-reference-view]");
    if (referenceViewerButton) {
      const preset = referenceViewerButton.dataset.referenceView;
      const index = Number(referenceViewerButton.dataset.index);
      await imageViewer.open(preset, index, {
        kind: "reference", title: `${preset === "_persona_" ? "人设" : "预设"}参考图 ${index + 1}`,
      });
      return;
    }
    const referenceDownloadButton = event.target.closest("[data-reference-download]");
    if (referenceDownloadButton) {
      await downloadReferenceImage(referenceDownloadButton.dataset.referenceDownload, referenceDownloadButton.dataset.index);
      return;
    }
    const viewerButton = event.target.closest("[data-image-viewer-id]");
    if (viewerButton) {
      await imageViewer.open(viewerButton.dataset.imageViewerId, Number(viewerButton.dataset.imageViewerSource) || 0);
      return;
    }
    const downloadButton = event.target.closest("[data-history-download]");
    if (downloadButton) { await downloadGenerationImage(downloadButton.dataset.historyDownload); return; }
    const sourceDownloadButton = event.target.closest("[data-history-source-download]");
    if (sourceDownloadButton) {
      await downloadGenerationSource(sourceDownloadButton.dataset.historySourceDownload, sourceDownloadButton.dataset.historySourceIndex);
      return;
    }
    const favoriteButton = event.target.closest("[data-history-favorite]");
    if (favoriteButton) {
      await updateGenerationRecord("favorite", favoriteButton.dataset.historyFavorite, bool(favoriteButton.dataset.historyValue));
      return;
    }
    const lockButton = event.target.closest("[data-history-lock]");
    if (lockButton) {
      await updateGenerationRecord("lock", lockButton.dataset.historyLock, bool(lockButton.dataset.historyValue));
      return;
    }
    const deleteHistoryButton = event.target.closest("[data-history-delete]");
    if (deleteHistoryButton) { await deleteGenerationRecord(deleteHistoryButton.dataset.historyDelete); return; }
    const historyStudioButton = event.target.closest("[data-history-studio]");
    if (historyStudioButton) { await addHistoryImageToStudio(historyStudioButton.dataset.historyStudio); return; }
    const taskActionButton = event.target.closest("[data-task-action]");
    if (taskActionButton) { await runTaskAction(taskActionButton.dataset.taskAction, taskActionButton.dataset.taskId); return; }
    const taskRecordButton = event.target.closest("[data-task-record]");
    if (taskRecordButton) {
      state.historyFavoriteOnly = false;
      state.historyMode = "all";
      state.historyGroupId = "";
      state.historyUserId = "";
      switchTab("history");
      await loadGenerationHistory(0, true);
      return;
    }
    if (event.target.closest("#studio-refresh")) { await loadStudio(); showToast("工作台素材已刷新"); return; }
    if (event.target.closest("#studio-generate")) { await createStudioGeneration(); return; }
    const studioDelete = event.target.closest("[data-studio-delete]");
    if (studioDelete) { await deleteStudioAsset(studioDelete.dataset.studioDeleteSlot, studioDelete.dataset.studioDelete); return; }
    const studioClear = event.target.closest("[data-studio-clear]");
    if (studioClear) { await clearStudioSlot(studioClear.dataset.studioClear); return; }
    if (event.target.closest("#persona-state-refresh")) { await updatePersonaState("refresh"); return; }
    if (event.target.closest("#persona-state-save")) { await updatePersonaState("update"); return; }
    if (event.target.closest("#config-export")) { await exportConfig(); showToast("脱敏配置已导出"); return; }
    if (event.target.closest("#config-import-preview")) { await importConfig("preview"); return; }
    if (event.target.closest("#config-import-apply")) { await importConfig("apply"); return; }
  } catch (error) {
    console.error(error);
    showToast(error.message || "操作失败", true);
    setSaveState("操作失败");
  }
});

document.addEventListener("toggle", (event) => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.open) return;
  if (details.matches(".generation-prompt")) void loadGenerationPrompt(details);
  if (details.matches(".generation-sources")) void loadGenerationSources(details);
}, true);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setThemeMenuOpen(false);
});

document.addEventListener("error", (event) => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  if (image.matches(".image-tile img")) {
    const tile = image.closest(".image-tile");
    tile?.classList.add("failed");
    image.alt = "参考图预览不可用";
    return;
  }
  if (image.matches(".generation-preview img")) {
    const preview = image.closest(".generation-preview");
    preview?.classList.add("failed");
    image.alt = "成功图片预览不可用";
    return;
  }
  if (image.matches(".generation-source-image")) {
    const tile = image.closest(".generation-source-tile");
    tile?.classList.remove("loading");
    tile?.classList.add("failed");
    image.alt = "输入原图预览不可用";
    return;
  }
  if (image.closest(".studio-asset")) {
    image.closest(".studio-asset")?.classList.add("failed");
    image.alt = "工作台素材预览不可用";
  }
}, true);

byId("preset-filter")?.addEventListener("input", (event) => {
  syncPresetDrafts();
  state.presetKeyword = event.target.value || "";
  renderPresets();
});
function updatePresetRowDraft(row) {
  syncPresetDrafts();
  const preset = state.config.presets[Number(row.dataset.presetIndex)];
  const summaryName = row.querySelector("[data-preset-summary-name]");
  const summaryPrompt = row.querySelector("[data-preset-summary-prompt]");
  if (summaryName) summaryName.textContent = preset?.name || "未命名预设";
  if (summaryPrompt) {
    const preview = String(preset?.prompt || "").replace(/\s+/g, " ").trim();
    summaryPrompt.textContent = preview ? `${preview.slice(0, 180)}${preview.length > 180 ? "…" : ""}` : "尚未填写提示词";
  }
  const format = row.querySelector('[data-preset="image_output_format"]')?.value || "auto";
  row.querySelectorAll("[data-preset-gif-option]").forEach((field) => { field.hidden = format !== "gif"; });
  const badge = row.querySelector("[data-preset-output-badge]");
  if (badge) badge.textContent = format === "auto" ? "跟随渠道" : format === "gif" ? "GIF 动图" : format.toUpperCase();
  const ratio = row.querySelector('[data-preset="image_aspect_ratio"]')?.value || "";
  const aspectBadge = row.querySelector("[data-preset-aspect-badge]");
  if (aspectBadge) aspectBadge.textContent = ratio || "默认比例";
  const channels = presetChannelIds(preset);
  const channelBadge = row.querySelector("[data-preset-channel-badge]");
  if (channelBadge) { channelBadge.hidden = !channels.length; channelBadge.textContent = channels.length > 1 ? `${channels.length} 个渠道` : channels[0] || ""; channelBadge.title = channels.join(" → "); }
  setSaveState("预设有未保存修改");
}
function updatePresetDraft(event) {
  const row = event.target.closest?.(".preset-row[data-preset-index]");
  if (!row) return;
  if (event.type === "change" && event.target.matches?.("[data-preset-channel]")) handlePresetChannelPickerEvent(event, state.config?.channels || []);
  else if (!event.target.matches?.("[data-preset]")) return;
  updatePresetRowDraft(row);
}
byId("preset-list").addEventListener("input", updatePresetDraft);
byId("preset-list").addEventListener("change", updatePresetDraft);
byId("preset-sort").addEventListener("change", (event) => {
  syncPresetDrafts();
  state.presetSort = PRESET_SORTS.has(event.target.value) ? event.target.value : "grouped";
  try { window.localStorage.setItem(PRESET_SORT_KEY, state.presetSort); } catch { /* 忽略存储不可用 */ }
  renderPresets();
});
byId("persona-channel-picker").addEventListener("change", updatePersonaChannelPicker);
byId("persona-channel-picker").addEventListener("click", updatePersonaChannelPicker);
byId("preset-reference-dialog").addEventListener("close", () => { state.activePresetReferences = ""; });
byId("preset-reference-close").addEventListener("click", () => byId("preset-reference-dialog").close());
byId("theme-select").addEventListener("change", (event) => { void changeTheme(event.target.value); });
byId("history-group-filter").addEventListener("change", async (event) => {
  try {
    state.historyGroupId = event.target.value;
    await loadGenerationHistory(0);
  } catch (error) {
    console.error(error);
    showToast(error.message || "群聊筛选失败", true);
  }
});
byId("history-user-filter").addEventListener("change", async (event) => {
  try {
    state.historyUserId = event.target.value;
    await loadGenerationHistory(0);
  } catch (error) {
    console.error(error);
    showToast(error.message || "个人筛选失败", true);
  }
});
byId("task-status-filter").addEventListener("change", async (event) => {
  try {
    state.taskStatus = event.target.value || "all";
    await loadTasks();
  } catch (error) {
    console.error(error);
    showToast(error.message || "任务筛选失败", true);
  }
});
document.addEventListener("change", async (event) => {
  const selection = event.target.closest?.("[data-studio-select]");
  if (selection) {
    if (selection.checked) state.studioSelections.add(selection.dataset.studioSelect);
    else state.studioSelections.delete(selection.dataset.studioSelect);
    selection.closest(".studio-asset")?.classList.toggle("selected", selection.checked);
    return;
  }
  const upload = event.target.closest?.("[data-studio-upload]");
  if (upload) {
    try {
      await uploadStudioAssets(upload.files, upload.dataset.studioUpload);
      upload.value = "";
    } catch (error) {
      console.error(error);
      showToast(error.message || "工作台素材上传失败", true);
    }
  }
});
byId("persona-upload").addEventListener("change", async (event) => {
  try { await uploadReferences(event.target.files, "_persona_"); event.target.value = ""; } catch (error) { showToast(error.message || "上传失败", true); }
});
byId("preset-reference-upload").addEventListener("change", async (event) => {
  if (state.presetReferenceBusy) return;
  setPresetReferenceBusy(true);
  try { await uploadReferences(event.target.files, state.activePresetReferences); event.target.value = ""; }
  catch (error) { showToast(error.message || "上传失败", true); }
  finally { setPresetReferenceBusy(false); }
});
byId("preset-reference-dialog").addEventListener("cancel", (event) => {
  if (state.presetReferenceBusy) event.preventDefault();
});

setTheme(storedTheme(), false);
document.body.dataset.activeTab = "overview";
setDensity(storedDensity(), false);
byId("status-breadcrumb").textContent = titles.overview[0];
updateStatusBar();

try {
  await bridge.ready();
  await loadConfig();
} catch (error) {
  console.error(error);
  showToast(error.message || "页面初始化失败", true);
  setSaveState("加载失败");
}

byId("channels-import-file")?.addEventListener("change", async (event) => {
  try { await importChannels(event.target.files?.[0]); }
  catch (error) { showToast(error.message || "渠道导入失败", true); }
  finally { event.target.value = ""; }
});
