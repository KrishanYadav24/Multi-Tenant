import { h } from './app.js';

const preference = 'exam-desk:sidebar-collapsed';
const desktop = window.matchMedia('(min-width: 801px)');

function storedPreference() {
  try {
    return localStorage.getItem(preference) === 'true';
  } catch {
    return false;
  }
}

export function createSidebar({ user, label, icon, brand, onNavigate, onPlan, onReports }) {
  let collapsed = storedPreference();
  let expandedOpen = true;
  let pinned = false;
  let hovered = false;
  const compact = () => desktop.matches && collapsed;
  const overlay = () => compact() || !desktop.matches;

  const toggle = h('button', { class: 'sidebar-toggle', type: 'button', 'aria-controls': 'workspace-navigation' }, icon('rail'));
  const nav = h('nav', { id: 'workspace-navigation', class: 'workspace-nav', 'aria-label': 'Workspace' });
  const element = h('aside', { class: 'sidebar' },
    h('div', { class: 'profile', role: 'group', 'aria-label': `${user.username}, ${label}`, title: user.username },
      h('span', { class: 'avatar', 'aria-hidden': 'true' }, user.username.slice(0, 2)),
      h('div', { class: 'profile-meta' }, h('small', {}, label), h('strong', {}, user.username))),
    toggle,
    h('div', { class: 'campus' }, h('small', {}, 'Campus'), h('strong', {}, user.campus)),
    nav,
    brand());

  const nodes = new Map();
  const navButton = (key, text, action) => {
    const item = h('button', { type: 'button', class: 'nav-item', 'aria-label': text, title: text, onclick: action },
      icon(key), h('span', { class: 'nav-label' }, text));
    nodes.set(key, item);
    return item;
  };

  let group;
  let parent;
  let submenu;
  let overview;
  function reflectSubmenu() {
    if (!submenu) return;
    const open = overlay() ? pinned || (compact() && hovered) : expandedOpen;
    submenu.hidden = !open;
    parent.setAttribute('aria-expanded', String(open));
  }

  function closeOverlay() {
    pinned = false;
    hovered = false;
    reflectSubmenu();
  }

  function submenuButton(text, action) {
    return h('button', { type: 'button', class: 'sidebar-sub-item', onclick: () => {
      if (overlay()) {
        parent.focus();
        closeOverlay();
      }
      action();
    } }, text);
  }

  if (user.role === 'admin') {
    parent = navButton('exams', 'Exam sessions', () => {
      if (overlay()) {
        pinned = !pinned;
        if (!pinned) hovered = false;
      } else {
        expandedOpen = !expandedOpen;
      }
      reflectSubmenu();
    });
    parent.removeAttribute('title');
    parent.classList.add('nav-disclosure');
    parent.setAttribute('aria-controls', 'exam-session-submenu');
    parent.append(icon('chevron'));
    overview = submenuButton('Overview', () => onNavigate('exams'));
    submenu = h('div', { id: 'exam-session-submenu', class: 'sidebar-submenu', role: 'group', 'aria-label': 'Exam session actions' },
      overview, submenuButton('Plan exam seating', onPlan), submenuButton('Reports', onReports));
    group = h('div', { class: 'sidebar-group' }, parent, submenu);
    group.addEventListener('pointerenter', (event) => {
      if (compact() && event.pointerType !== 'touch') {
        hovered = true;
        reflectSubmenu();
      }
    });
    group.addEventListener('pointerleave', () => {
      hovered = false;
      if (!submenu.contains(document.activeElement)) reflectSubmenu();
    });
    group.addEventListener('focusout', (event) => {
      if (overlay() && !group.contains(event.relatedTarget)) closeOverlay();
    });
    group.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' && event.target === parent) {
        event.preventDefault();
        if (overlay()) pinned = true;
        else expandedOpen = true;
        reflectSubmenu();
        overview.focus();
      } else if (event.key === 'Escape' && !submenu.hidden) {
        event.preventDefault();
        parent.focus();
        if (overlay()) closeOverlay();
        else {
          expandedOpen = false;
          reflectSubmenu();
        }
      }
    });
    nav.append(group, navButton('halls', 'Exam halls', () => onNavigate('halls')),
      navButton('staff', 'Invigilators', () => onNavigate('staff')));
  } else {
    nav.append(navButton('exams', user.role === 'student' ? 'My seat' : 'My duties', () => onNavigate('exams')));
  }

  function applyLayout() {
    element.parentElement?.classList.toggle('sidebar-collapsed', compact());
    const text = compact() ? 'Expand sidebar' : 'Collapse sidebar';
    toggle.setAttribute('aria-label', text);
    toggle.setAttribute('title', text);
    toggle.setAttribute('aria-expanded', String(!compact()));
    closeOverlay();
  }

  toggle.addEventListener('click', () => {
    collapsed = !collapsed;
    try {
      localStorage.setItem(preference, String(collapsed));
    } catch {
      // The toggle still works when preferences cannot be stored.
    }
    applyLayout();
  });
  const dismissOutside = (event) => {
    if (group && overlay() && !group.contains(event.target)) closeOverlay();
  };
  document.addEventListener('pointerdown', dismissOutside);
  desktop.addEventListener('change', applyLayout);

  return {
    element,
    mount: applyLayout,
    destroy() {
      document.removeEventListener('pointerdown', dismissOutside);
      desktop.removeEventListener('change', applyLayout);
    },
    setActive(tab) {
      for (const [key, item] of nodes) {
        item.classList.toggle('active', key === tab);
        if (key === tab && item !== parent) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
      }
      if (tab === 'exams') overview?.setAttribute('aria-current', 'page');
      else overview?.removeAttribute('aria-current');
    },
  };
}
