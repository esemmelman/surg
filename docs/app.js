import { backend } from './config.js';

const byId = id => document.getElementById(id);
const key = 'surg.session';
const groups = ['Questions for the care team', 'Before surgery', 'Surgery day', 'Recovery', 'Medications', 'Follow-up'];
let plan;
let progress = {};
let filter = 'All';
let operation = Promise.resolve();
let generation = 0;

class RequestError extends Error {
  constructor(status) {
    super('Request failed');
    this.status = status;
  }
}

function node(tag, content, className) {
  const element = document.createElement(tag);
  if (content) element.textContent = content;
  if (className) element.className = className;
  return element;
}

async function request(path, options = {}) {
  const response = await fetch(new URL(path, backend.url), {
    ...options,
    cache: 'no-store',
    headers: {
      apikey: backend.key,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  if (!response.ok) throw new RequestError(response.status);
  if (response.status !== 204) return response.json();
}

async function rpc(name, body) {
  const value = await request('/rest/v1/rpc/' + name, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (value.status === 'denied') throw new RequestError(401);
  if (value.status === 'limited') throw new RequestError(429);
  if (value.status !== 'ok') throw new RequestError(400);
  return value;
}

function checklist(action, fields = {}, token = localStorage.getItem(key)) {
  return rpc('surg_checklist', { token, action, ...fields });
}

function showLock(message = '') {
  generation++;
  plan = undefined;
  progress = {};
  for (const id of ['appointments', 'items', 'links', 'progress', 'sync']) byId(id).replaceChildren();
  byId('dashboard').hidden = true;
  byId('lock').hidden = false;
  byId('login-status').textContent = message;
}

function showError(error) {
  if (error.status === 401) {
    localStorage.removeItem(key);
    showLock('This browser’s sign-in expired. Enter the passcode to reconnect.');
  } else if (plan) {
    byId('sync').textContent = 'Couldn’t sync. Check your connection.';
  } else {
    byId('login-status').textContent = 'Couldn’t load the plan. Retrying when connected.';
  }
}

function queue(callback) {
  const current = generation;
  operation = operation.then(async () => {
    if (current !== generation) return;
    try {
      await callback(current);
    } catch (error) {
      if (current === generation) showError(error);
    }
  });
}

function link(label, href) {
  const element = node('a', label);
  element.href = href;
  if (href.startsWith('https:')) {
    element.target = '_blank';
    element.rel = 'noopener noreferrer';
  }
  return element;
}

function render() {
  byId('lock').hidden = true;
  byId('dashboard').hidden = false;
  const appointments = byId('appointments');
  appointments.replaceChildren();
  for (const appointment of plan.appointments) {
    const card = node('section', '', 'card');
    card.append(node('h2', appointment.title), node('p', appointment.when), node('p', appointment.detail));
    appointments.append(card);
  }
  byId('links').replaceChildren();
  for (const source of plan.sources) {
    const item = node('li');
    item.append(link(source.title, source.url));
    byId('links').append(item);
  }
  for (const button of byId('filters').children) {
    button.setAttribute('aria-pressed', String(button.textContent === filter));
  }
  const tasks = plan.items.filter(item => item.id);
  byId('progress').textContent = tasks.filter(item => progress[item.id]).length + ' of ' + tasks.length + ' tasks completed';
  const list = byId('items');
  list.replaceChildren();
  for (const group of groups.filter(group => filter === 'All' || filter === group)) {
    const section = node('section', '', group === groups[0] ? 'group alert' : 'group');
    section.append(node('h2', group));
    for (const item of plan.items.filter(item => item.group === group)) {
      const row = node('div', '', item.id ? 'row' : 'row reference');
      if (item.id) {
        const checkbox = node('input');
        checkbox.type = 'checkbox';
        checkbox.checked = progress[item.id] || false;
        checkbox.addEventListener('change', () => {
          const completed = checkbox.checked;
          checkbox.disabled = true;
          queue(async current => {
            byId('sync').textContent = 'Saving…';
            try {
              await checklist('write', { task: item.id, checked: completed });
              if (current !== generation) return;
              progress[item.id] = completed;
              render();
              byId('sync').textContent = 'Synced';
            } finally {
              checkbox.checked = progress[item.id] || false;
              checkbox.disabled = false;
            }
          });
        });
        const label = node('label');
        label.append(checkbox, node('span', item.title));
        row.append(label);
      } else {
        row.append(node('strong', item.title));
      }
      if (item.when) row.append(node('p', item.when, 'meta'));
      if (item.detail) row.append(node('p', item.detail));
      if (item.phone) {
        const paragraph = node('p');
        paragraph.append(link(item.phone, 'tel:' + item.phone.replace(/\D/g, '')));
        row.append(paragraph);
      }
      section.append(row);
    }
    list.append(section);
  }
}

function sync() {
  if (!backend || !localStorage.getItem(key)) return;
  queue(async current => {
    const updated = await checklist('read');
    if (current !== generation) return;
    if (!updated.plan) {
      showLock('The private plan has not been loaded yet.');
      return;
    }
    const changed = JSON.stringify(updated.progress) !== JSON.stringify(progress)
      || JSON.stringify(updated.plan) !== JSON.stringify(plan);
    progress = updated.progress;
    plan = updated.plan;
    if (changed || byId('dashboard').hidden) render();
    byId('sync').textContent = 'Synced';
  });
}

for (const label of ['All', ...groups]) {
  const button = node('button', label);
  button.addEventListener('click', () => {
    filter = label;
    render();
  });
  byId('filters').append(button);
}

byId('login').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.submitter;
  const input = byId('passcode');
  button.disabled = true;
  byId('login-status').textContent = 'Unlocking…';
  try {
    const value = await rpc('surg_unlock', { passcode: input.value });
    localStorage.setItem(key, value.token);
    sync();
  } catch (error) {
    byId('login-status').textContent = error.status === 429 ? 'Too many attempts. Try again later.'
      : [400, 401, 403].includes(error.status) ? 'Passcode not accepted.'
      : 'Couldn’t connect. Try again.';
  } finally {
    input.value = '';
    button.disabled = false;
  }
});

byId('sign-out').addEventListener('click', async () => {
  try {
    const token = localStorage.getItem(key);
    localStorage.removeItem(key);
    showLock();
    if (token) await checklist('logout', {}, token);
  } catch {
    byId('login-status').textContent = 'Signed out of this browser. The server could not confirm sign-out.';
  }
});

if (!backend) {
  byId('login').hidden = true;
  byId('login-status').textContent = 'Private sync is being set up.';
} else {
  sync();
  setInterval(() => {
    if (!document.hidden) sync();
  }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync();
  });
  window.addEventListener('online', sync);
  window.addEventListener('storage', event => {
    if (event.key === key && !event.newValue) showLock();
  });
}
