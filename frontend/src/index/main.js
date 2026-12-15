// Workbench shell routing, sidebar behavior, and iframe message handling.

import { initializeIndexWidgets, showAnnouncementModal } from './help-feedback.js';
import { syncThemeToFrame, toggleTheme } from './theme-lang-sync.js';
import 'virtual:mediaforge-i18n';
import '@tailwindcss/browser';
import './version-check.js';
import { apiJson } from '../services/http.js';
import { getPendingFeedbackCount } from '../services/feedback-admin.js';

const FEEDBACK_BADGE_REFRESH_MS = 60 * 1000;
let feedbackBadgeTimer = null;

function renderFeedbackBadge(count) {
    const badge = document.getElementById('feedbackPendingBadge');
    if (!badge) return;
    const n = Number(count) || 0;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.toggle('is-hidden', n <= 0);
    const label = n > 0 ? `反馈管理，${n} 条待处理` : '反馈管理';
    const pill = document.getElementById('nav-feedback-admin');
    if (pill) pill.title = label;
}

async function refreshFeedbackBadge() {
    try {
        renderFeedbackBadge(await getPendingFeedbackCount());
    } catch (e) {
        // 请求失败时保留上一次的数字，避免角标闪烁；无权限时在 startFeedbackBadge 之前已过滤。
    }
}

function startFeedbackBadge() {
    refreshFeedbackBadge();
    if (feedbackBadgeTimer) return;
    feedbackBadgeTimer = window.setInterval(() => {
        if (!document.hidden) refreshFeedbackBadge();
    }, FEEDBACK_BADGE_REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) refreshFeedbackBadge();
    });
}

const pageLeaveGuards = {};
let closeHelpDrawer = () => {};

        function generateUUID() {
            if (typeof crypto !== 'undefined' && crypto.randomUUID) {
                try { return crypto.randomUUID(); } catch (e) { }
            }
            return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
                var r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
                return v.toString(16);
            });
        }
        const CID = localStorage.getItem("client_id") || generateUUID();
        localStorage.setItem("client_id", CID);
        const ACTIVE_PAGE_KEY = 'studio_active_page';
        const LOCAL_NAV_COLLAPSED_KEY = 'studio_local_nav_collapsed';
        const SIDEBAR_PINNED_KEY = 'studio_sidebar_pinned';
        const DEFAULT_PAGE_ID = 'canvas';
        const PAGE_IDS = ['angle','gaussian','pose-studio','map-stitch','gpt-chat','canvas','asset-manager','storage-manager','public-video-links','my-account','api-settings','comfyui-settings','user-management','user-data-migration','feedback-admin','broadcast-admin'];
        const LEGACY_USER_MANAGEMENT_TABS = {'access-control':'access','storage-quota':'quota'};
        const LOCAL_PAGE_IDS = ['angle','gaussian','pose-studio','map-stitch'];
        const PAGE_META = {
            canvas: ['无限画布', '就绪'],
            'gpt-chat': ['GPT 对话', '准备开始对话'],
            'asset-manager': ['素材库', '浏览与整理素材'],
            'storage-manager': ['空间管理', '管理文件与存储空间'],
            'public-video-links': ['外发链接', '管理供应商视频下载授权'],
            'api-settings': ['API 设置', '管理 Connections 与 Models'],
            'comfyui-settings': ['工作流设置', '配置工作流节点'],
            'my-account': ['我的账户', '账户设置'],
            'user-management': ['用户管理', '管理团队成员'],
            'user-data-migration': ['数据迁移', '迁移本地数据'],
            angle: ['视角粗调', '定制工具'], gaussian: ['视角微调', '定制工具'], 'pose-studio': ['姿势编辑', '定制工具'], 'map-stitch': ['地图扩展', '定制工具'],
            'feedback-admin': ['反馈管理', '管理用户反馈'], 'broadcast-admin': ['全局广播', '发布通知']
        };

        function updateWorkbenchMeta(id) {
            const meta = PAGE_META[id] || [id, ''];
            const title = document.getElementById('workbenchTitle');
            const status = document.getElementById('workbenchStatus');
            if (title) title.textContent = meta[0];
            if (status) status.textContent = meta[1];
            document.title = `${meta[0]} · MediaForge`;
        }

        function pageTriggers(pageId) {
            return Array.from(document.querySelectorAll(`[data-page-id="${CSS.escape(pageId)}"]`));
        }

        function pageTrigger(pageId) {
            return pageTriggers(pageId)[0] || null;
        }

        function setSidebarPinned(pinned, options = {}) {
            const sidebar = document.getElementById('studioSidebar');
            const logo = document.getElementById('sidebarLogoToggle');
            if(!sidebar) return;
            sidebar.classList.toggle('is-pinned', pinned);
            if(!pinned) {
                sidebar.classList.remove('is-touch-expanded');
                sidebar.classList.add('is-collapsing');
                // Keep the collapsed state stable until the pointer leaves the
                // sidebar. Otherwise :hover can immediately re-expand it.
                sidebar.classList.add('is-hover-suppressed');
                window.setTimeout(() => sidebar.classList.remove('is-collapsing'), 360);
            } else {
                sidebar.classList.remove('is-collapsing');
                sidebar.classList.remove('is-hover-suppressed');
            }
            if(logo) {
                logo.setAttribute('aria-pressed', pinned ? 'true' : 'false');
                logo.setAttribute('aria-label', pinned ? '收起导航栏' : '展开导航栏');
                logo.title = pinned ? '收起导航栏' : '展开导航栏';
            }
            if(!options.skipRemember) localStorage.setItem(SIDEBAR_PINNED_KEY, pinned ? '1' : '0');
        }

        function toggleSidebarPinned(event) {
            event?.preventDefault?.();
            event?.stopPropagation?.();
            const sidebar = document.getElementById('studioSidebar');
            if (!sidebar) return;
            if (sidebar.classList.contains('is-pinned') || sidebar.classList.contains('is-touch-expanded')) {
                setSidebarPinned(false);
            } else {
                setSidebarPinned(true);
            }
        }

        function restoreSidebarPinned() {
            setSidebarPinned(localStorage.getItem(SIDEBAR_PINNED_KEY) === '1', { skipRemember:true });
        }

        function bindSidebarTouchExpand() {
            const sidebar = document.getElementById('studioSidebar');
            if(!sidebar || sidebar.dataset.touchExpandBound === '1') return;
            sidebar.dataset.touchExpandBound = '1';
            const expand = event => {
                if(event.pointerType && event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
                if(!sidebar.classList.contains('is-pinned')) sidebar.classList.add('is-touch-expanded');
            };
            const collapseOutside = event => {
                if(event.pointerType && event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
                if(!sidebar.contains(event.target) && !sidebar.classList.contains('is-pinned')) sidebar.classList.remove('is-touch-expanded');
            };
            sidebar.addEventListener('pointerdown', expand, { passive:true });
            sidebar.addEventListener('touchstart', expand, { passive:true });
            document.addEventListener('pointerdown', collapseOutside, { passive:true });
            document.addEventListener('touchstart', collapseOutside, { passive:true });
        }

        function setLocalNavCollapsed(collapsed, options = {}) {
            const group = document.getElementById('local-nav-group');
            const toggle = document.getElementById('local-nav-toggle');
            if(group) group.classList.toggle('is-collapsed', collapsed);
            if(toggle) {
                toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
                toggle.title = collapsed ? '展开定制功能' : '折叠定制功能';
            }
            if(!options.skipRemember) localStorage.setItem(LOCAL_NAV_COLLAPSED_KEY, collapsed ? '1' : '0');
        }

        function toggleLocalNav() {
            const group = document.getElementById('local-nav-group');
            setLocalNavCollapsed(!group?.classList.contains('is-collapsed'));
        }

        function restoreLocalNav(id) {
            const savedCollapsed = localStorage.getItem(LOCAL_NAV_COLLAPSED_KEY) === '1';
            setLocalNavCollapsed(savedCollapsed && !LOCAL_PAGE_IDS.includes(id), { skipRemember:true });
        }

        function resetStudioRootScroll() {
            try {
                window.scrollTo(0, 0);
                document.documentElement.scrollTop = 0;
                document.body.scrollTop = 0;
            } catch(e) {}
        }

        // 声明了"离开需确认"的页面集合（由子页面通过 page-guard 消息维护）
        function switchUI(el, id, options = {}) {
            resetStudioRootScroll();
            const legacyUserTab = LEGACY_USER_MANAGEMENT_TABS[id] || '';
            if(legacyUserTab) id = 'user-management';
            if(!PAGE_IDS.includes(id)) id = DEFAULT_PAGE_ID;
            updateWorkbenchMeta(id);
            document.querySelectorAll('[data-mobile-page]').forEach(btn => btn.classList.toggle('active', btn.dataset.mobilePage === id));

            // 离开前确认：若当前激活页声明了守卫且非强制切换，则先询问该页能否离开
            try {
                const prevFrame = document.querySelector('.stage iframe.active');
                if (!options.force && prevFrame && prevFrame.id !== ('frame-' + id) && prevFrame.contentWindow) {
                    const prevId = prevFrame.id.replace('frame-', '');
                    if (pageLeaveGuards[prevId]) {
                        // 交给子页面弹确认框；用户确认后会回传 page-leave-allow，再由宿主 force 切换
                        prevFrame.contentWindow.postMessage({ type: 'page-leave-check', from: prevId, target: id }, '*');
                        return; // 暂不切换，等待子页面回复
                    }
                }
            } catch(e) {}

            // 通知被切走的当前激活页面（用于自重置等）
            try {
                const prevFrame = document.querySelector('.stage iframe.active');
                if (prevFrame && prevFrame.id !== ('frame-' + id) && prevFrame.contentWindow) {
                    const prevId = prevFrame.id.replace('frame-', '');
                    prevFrame.contentWindow.postMessage({ type: 'page-hidden', page: prevId }, '*');
                }
            } catch(e) {}
            document.querySelectorAll('.nav-item,.side-pill').forEach(n => n.classList.remove('active'));
            if(el) el.classList.add('active');
            // 记下目标页在本次切换前是否已经显示：已显示时再点一次同一入口不算"重新打开"，不应触发刷新。
            const targetWasActive = Boolean(document.getElementById('frame-' + id)?.classList.contains('active'));
            document.querySelectorAll('iframe').forEach(f => f.classList.remove('active'));
            const target = document.getElementById('frame-' + id);
            // 子页面中的普通链接可能曾把 iframe 导航到别的页面；恢复入口时
            // 必须把它指回该 iframe 声明的页面，否则只切换 active 类不会恢复画布。
            if (target && target.dataset.src) {
                const expectedSrc = new URL(target.dataset.src, location.href).href;
                if (target.src && target.src !== expectedSrc) target.src = target.dataset.src;
            }
            if(id === 'user-management' && legacyUserTab && !target.src) target.dataset.src = `/static/user-management.html#${legacyUserTab}`;
            target.classList.add('active');
            // 切换功能页面时自动收起帮助面板：不同页面的帮助内容互相独立，
            // 避免面板停留在旧页面的内容上造成误解。
            closeHelpDrawer();
            const notifyAccountFocus = () => {
                if (id !== 'my-account') return;
                try { target.contentWindow?.postMessage({ type: 'account-focus' }, '*'); } catch(e) {}
            };
            if (!target.src) {
                target.addEventListener('load', notifyAccountFocus, { once:true });
                target.src = target.dataset.src;
            } else {
                notifyAccountFocus();
            }
            if(!options.skipRemember) localStorage.setItem(ACTIVE_PAGE_KEY, id);
            // sync theme to newly activated iframe
            syncThemeToFrame(target);
            if(LOCAL_PAGE_IDS.includes(id)) {
                setLocalNavCollapsed(false, { skipRemember:true });
            } else {
                setLocalNavCollapsed(localStorage.getItem(LOCAL_NAV_COLLAPSED_KEY) === '1', { skipRemember:true });
            }
            // 切换到画布时通知刷新工作流列表（防止在 comfyui-settings 修改后画布未及时更新）
            if (id === 'canvas' && target.src) {
                try { target.contentWindow?.postMessage({ type: 'canvas-focus' }, '*'); } catch(e) {}
            }
            // 切换/重新打开空间管理时通知其刷新用量与文件列表。iframe 懒加载后
            // 再次激活只切 active 类、不会重载，若不通知会一直显示切走前的旧数据。
            if (id === 'storage-manager' && target.src) {
                try { target.contentWindow?.postMessage({ type: 'storage-focus' }, '*'); } catch(e) {}
            }
            // 同理：素材库 iframe 再次激活时不会重载，通知它刷新资产库/提示词库/共享文件夹等数据。
            // 仅在它由隐藏变为显示时通知；本来就显示着时再点同一入口不刷新，避免打断正在进行的操作。
            if (id === 'asset-manager' && target.src && !targetWasActive) {
                try { target.contentWindow?.postMessage({ type: 'asset-focus' }, '*'); } catch(e) {}
            }
            resetStudioRootScroll();
        }

        function forwardStudioApiChange(data) {
            if(!data || !['providers-changed','workflows-changed','comfy-instances-changed'].includes(data.type)) return;
            document.querySelectorAll('iframe').forEach(iframe => {
                try {
                    if (iframe && iframe.contentWindow) iframe.contentWindow.postMessage(data, '*');
                } catch(e) {}
            });
        }

        window.addEventListener('message', event => {
            if (event.origin && event.origin !== location.origin) return;
            const d = event.data || {};
            if (d.type === 'studio-open-asset-storage') {
                switchUI(pageTrigger('storage-manager'), 'storage-manager');
                return;
            }
            if (d.type === 'studio-open-account') {
                switchUI(pageTrigger('my-account'), 'my-account');
                return;
            }
            // 反馈管理页修改状态或删除后，立即刷新侧边栏角标
            if (d.type === 'feedback-changed') {
                if (feedbackBadgeTimer) refreshFeedbackBadge();
                return;
            }
            // 子页面声明/取消"离开需确认"守卫
            if (d.type === 'page-guard' && d.page) {
                pageLeaveGuards[d.page] = !!d.active;
                return;
            }
            // 子页面确认离开后，宿主强制切换到目标页
            if (d.type === 'page-leave-allow' && d.target) {
                pageLeaveGuards[d.from] = false; // 放行后解除守卫，避免再次拦截
                const trigger = pageTrigger(d.target);
                switchUI(trigger, d.target, { force: true });
                return;
            }
            forwardStudioApiChange(event.data);
        });

        try {
            const studioApiChannel = new BroadcastChannel('studio-api');
            studioApiChannel.addEventListener('message', event => forwardStudioApiChange(event.data));
        } catch(e) {}

        function restoreActivePage() {
            restoreSidebarPinned();
            const savedId = localStorage.getItem(ACTIVE_PAGE_KEY);
            const id = PAGE_IDS.includes(savedId) || LEGACY_USER_MANAGEMENT_TABS[savedId] ? savedId : DEFAULT_PAGE_ID;
            if(LEGACY_USER_MANAGEMENT_TABS[id]) localStorage.setItem(ACTIVE_PAGE_KEY, 'user-management');
            restoreLocalNav(id);
            const trigger = LEGACY_USER_MANAGEMENT_TABS[id] ? document.getElementById('nav-user-management') : pageTrigger(id);
            switchUI(trigger, id, { skipRemember:true });
            document.documentElement.classList.remove('studio-route-booting');
        }
        function initializeWorkbench() {
            closeHelpDrawer = initializeIndexWidgets().closeHelpDrawer;
            restoreActivePage();
            bindSidebarTouchExpand();
            document.getElementById('studioSidebar')?.addEventListener('pointerleave', () => {
                document.getElementById('studioSidebar')?.classList.remove('is-hover-suppressed');
            });
            document.querySelectorAll('.nav-item').forEach(item => {
                item.setAttribute('role', 'button');
                item.setAttribute('tabindex', '0');
                item.addEventListener('keydown', event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    if (item.dataset.pageId) switchUI(item, item.dataset.pageId);
                });
            });
            applyAccessControl();
        }

        // --- 访问控制：按当前用户权限过滤侧边栏页面入口 ---
        async function applyAccessControl() {
            let me;
            try {
                me = await apiJson('/api/access-control/me', { credentials:'same-origin' });
            } catch(e) { return; }

            const allowed = new Set(me && Array.isArray(me.pages) ? me.pages : []);
            let hidActive = false;
            PAGE_IDS.forEach(pid => {
                pageTriggers(pid).forEach(el => {
                    const visible = allowed.has(pid);
                    el.style.display = visible ? '' : 'none';
                    // 管理员入口在 HTML 中默认带 is-hidden（display:none !important），需同步移除才能显示
                    el.classList.toggle('is-hidden', !visible);
                    if (!visible && el.classList.contains('active')) hidActive = true;
                });
            });
            // 若当前激活页被裁剪，回退到第一个允许的页面
            if (hidActive) {
                const fallback = PAGE_IDS.find(p => allowed.has(p)) || DEFAULT_PAGE_ID;
                const trigger = pageTrigger(fallback);
                switchUI(trigger, fallback);
            }
            // 仅拥有反馈管理权限的用户才请求待处理数量，其余用户不产生请求
            if (allowed.has('feedback-admin')) startFeedbackBadge();
        }
        const host = window.location.host;
        if (host) {
            const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
            const ws = new WebSocket(`${protocol}://${host}/ws/stats?client_id=${CID}`);
            ws.addEventListener('message', (event) => {
                const data = JSON.parse(event.data);
                if (data.type === 'cloud_status') {
                    const iframe = document.querySelector('iframe.active');
                    if (iframe && iframe.contentWindow) {
                        iframe.contentWindow.postMessage(data, '*');
                    }
                } else if (data.type === 'canvas_updated') {
                    const iframe = document.querySelector('iframe.active');
                    if (iframe && iframe.contentWindow) {
                        iframe.contentWindow.postMessage(data, '*');
                    }
                } else if (data.type === 'asset_library_updated') {
                    document.querySelectorAll('iframe').forEach(iframe => {
                        if (iframe && iframe.contentWindow) iframe.contentWindow.postMessage(data, '*');
                    });
                } else if (data.type === 'announcement') {
                    showAnnouncementModal(data.data);
                }
            });
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initializeWorkbench, { once:true });
        } else {
            initializeWorkbench();
        }

        document.addEventListener('click', event => {
            const target = event.target.closest('[data-page-id], [data-studio-action]');
            if (!target) return;
            const pageId = target.dataset.pageId;
            if (pageId) {
                event.preventDefault();
                switchUI(target, pageId);
                return;
            }
            switch (target.dataset.studioAction) {
                case 'toggle-sidebar': toggleSidebarPinned(event); break;
                case 'toggle-local-nav': toggleLocalNav(); break;
                case 'toggle-theme': toggleTheme(); break;
                case 'open-guide': window.open(target.dataset.href, '_blank', 'noopener'); break;
                case 'reload': location.reload(); break;
                case 'dismiss-version': document.getElementById('versionToast').classList.remove('is-visible'); break;
            }
        });
