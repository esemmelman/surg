import { backend } from './config.js';

const byId = id => document.getElementById(id);
const key = 'surg.session';
const groups = ['Questions for the care team', 'Before surgery', 'Surgery day', 'Recovery', 'Medications', 'Follow-up'];
let plan;
let progress = {};
let filter = 'All';
let operation = Promise.resolve();
let generation = 0;
let openItemKey;
let itemDraft;
let noteDraft;
let renderedNotes;
const noteDate = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', weekday: 'short', timeZone: 'America/Los_Angeles',
});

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
  if (value.status === 'conflict') throw new RequestError(409);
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
  for (const id of ['notes-dialog', 'item-dialog']) byId(id).close();
  itemDraft = undefined;
  openItemKey = undefined;
  noteDraft = undefined;
  renderedNotes = undefined;
  byId('item-form').reset();
  byId('note-form').reset();
  byId('save-note').disabled = false;
  byId('item-form').querySelector('button').disabled = false;
  byId('notes-list').replaceChildren();
  byId('notes-title').textContent = '';
  for (const id of ['appointments', 'items', 'links', 'progress', 'sync']) byId(id).replaceChildren();
  byId('dashboard').hidden = true;
  byId('lock').hidden = false;
  byId('login-status').textContent = message;
}

function showError(error) {
  if (error.status === 401) {
    localStorage.removeItem(key);
    showLock('This browserâ€™s sign-in expired. Enter the passcode to reconnect.');
  } else if (plan) {
    byId('sync').textContent = 'Couldnâ€™t sync. Check your connection.';
  } else {
    byId('login-status').textContent = 'Couldnâ€™t load the plan. Retrying when connected.';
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
    const items = plan.items.filter(item => item.group === group);
    if (items.length === 0) section.append(node('p', 'No items in this category.', 'empty'));
    for (const item of items) {
      const row = node('div', '', item.id ? 'row' : 'row reference');
      const heading = node('div', '', 'item-heading');
      if (item.id) {
        const checkbox = node('input');
        checkbox.type = 'checkbox';
        checkbox.setAttribute('aria-label', 'Mark ' + item.title + ' complete');
        checkbox.checked = progress[item.id] || false;
        checkbox.addEventListener('change', () => {
          const completed = checkbox.checked;
          checkbox.disabled = true;
          queue(async current => {
            byId('sync').textContent = 'Savingâ€¦';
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
        heading.append(checkbox);
      }
      const title = node('button', item.title, 'item-title');
      title.addEventListener('click', () => openNotes(item.key));
      heading.append(title);
      row.append(heading);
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
  if (byId('notes-dialog').open) renderNotes();
}

function sync() {
  if (!backend || !localStorage.getItem(key)) return;
  queue(refresh);
}

async function refresh(current) {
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
}

function activeItem() {
  return plan?.items.find(item => item.key === openItemKey);
}

function formatDate(value) {
  const parts = Object.fromEntries(noteDate.formatToParts(value).map(part => [part.type, part.value]));
  return parts.month + '. ' + parts.day + ' ' + parts.weekday + '.';
}

function prepareNote(note) {
  noteDraft = note || { key: crypto.randomUUID() };
  byId('note-label').textContent = note ? 'Edit note' : 'New note';
  byId('note-body').value = note?.body || '';
  byId('note-date').textContent = formatDate(note ? new Date(note.created_at) : new Date());
  byId('save-note').textContent = note ? 'Save note' : 'Add note';
  byId('cancel-note-edit').hidden = !note;
  byId('note-status').textContent = '';
}

function openNotes(itemKey) {
  openItemKey = itemKey;
  renderedNotes = undefined;
  prepareNote();
  renderNotes();
  byId('notes-dialog').showModal();
}

function formattedBody(value) {
  const body = node('p');
  const pattern = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    body.append(value.slice(cursor, match.index), node(match[1] ? 'strong' : 'em', match[1] || match[2]));
    cursor = match.index + match[0].length;
  }
  body.append(value.slice(cursor));
  return body;
}

function renderNotes() {
  const item = activeItem();
  if (!item) {
    byId('notes-dialog').close();
    return;
  }
  byId('notes-title').textContent = item.title;
  const notes = item.notes || [];
  const signature = JSON.stringify(notes);
  if (signature === renderedNotes) return;
  renderedNotes = signature;
  const list = byId('notes-list');
  list.replaceChildren();
  if (!notes.length) list.append(node('p', 'No notes yet.', 'empty'));
  for (const note of notes) {
    const article = node('article', '', 'note');
    const date = new Date(note.created_at);
    const time = node('time');
    time.dateTime = date.toISOString();
    time.append(node('strong', formatDate(date)));
    const actions = node('div', '', 'actions');
    const edit = node('button', 'Edit note', 'secondary');
    edit.addEventListener('click', () => {
      prepareNote(note);
      byId('note-body').focus();
    });
    const remove = node('button', 'Delete note', 'danger');
    remove.addEventListener('click', () => {
      if (!confirm('Delete this note?')) return;
      mutate('delete_note', item.key, { note_key: note.key, revision: note.revision }, 'note-status', () => {
        if (noteDraft.key === note.key) prepareNote();
      });
    });
    actions.append(edit, remove);
    article.append(time, formattedBody(note.body), actions);
    list.append(article);
  }
}

function mutate(action, itemKey, payload, statusId, onSuccess, submitter) {
  const status = byId(statusId);
  if (submitter) submitter.disabled = true;
  status.textContent = 'Savingâ€¦';
  queue(async current => {
    try {
      await rpc('surg_manage', { token: localStorage.getItem(key), action, item_key: itemKey, payload });
      if (current !== generation) return;
      onSuccess();
    } catch (error) {
      if (current !== generation) return;
      if (error.status === 401) throw error;
      status.textContent = error.status === 409
        ? 'This entry changed on another device. Reopen it for the latest version.'
        : 'Couldnâ€™t save. Try again.';
      return;
    } finally {
      if (submitter) submitter.disabled = false;
    }
    await refresh(current);
  });
}

function openItemEditor(item) {
  itemDraft = item || { key: crypto.randomUUID() };
  byId('item-editor-title').textContent = item ? 'Edit item' : 'Add item';
  byId('item-form').reset();
  for (const field of ['title', 'when', 'detail', 'phone']) {
    byId('item-' + field).value = item?.[field] || '';
  }
  byId('item-category').value = item?.group || (groups.includes(filter) ? filter : groups[1]);
  byId('item-status').textContent = '';
  byId('item-dialog').showModal();
}

for (const group of groups) {
  byId('item-category').append(new Option(group));
}

byId('add-item').addEventListener('click', () => openItemEditor());
byId('close-notes').addEventListener('click', () => byId('notes-dialog').close());
byId('close-item-editor').addEventListener('click', () => byId('item-dialog').close());
byId('edit-item').addEventListener('click', () => {
  const item = activeItem();
  if (item) openItemEditor(item);
});
byId('delete-item').addEventListener('click', () => {
  const item = activeItem();
  if (!item || !confirm('Delete this item and its notes?')) return;
  mutate('delete_item', item.key, { revision: item.revision || 0 }, 'note-status', () => {
    byId('notes-dialog').close();
  });
});

byId('item-form').addEventListener('submit', event => {
  event.preventDefault();
  const draft = itemDraft;
  const title = byId('item-title').value.trim();
  if (!title) {
    byId('item-status').textContent = 'Enter a title.';
    return;
  }
  const group = byId('item-category').value;
  const fields = Object.fromEntries(['when', 'detail', 'phone'].map(field => [field, byId('item-' + field).value]));
  mutate(draft.title ? 'edit_item' : 'add_item', draft.key, {
    title, group, revision: draft.revision || 0, ...fields,
  }, 'item-status', () => {
    if (filter !== 'All') filter = group;
    byId('item-dialog').close();
  }, event.submitter);
});

byId('note-form').addEventListener('submit', event => {
  event.preventDefault();
  const body = byId('note-body').value.trim();
  if (!body) {
    byId('note-status').textContent = 'Enter a note.';
    return;
  }
  const draft = noteDraft;
  mutate(draft.revision ? 'edit_note' : 'add_note', openItemKey, {
    body, note_key: draft.key, revision: draft.revision,
  }, 'note-status', () => {
    if (noteDraft === draft) prepareNote();
  }, event.submitter);
});
byId('cancel-note-edit').addEventListener('click', () => prepareNote());
for (const button of document.querySelectorAll('[data-format]')) {
  button.addEventListener('click', () => {
    const input = byId('note-body');
    const { selectionStart: start, selectionEnd: end, value } = input;
    if (button.dataset.format === 'bullet') {
      const lineStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
      const selection = value.slice(lineStart, end);
      const bulleted = selection.split('\n').map(line => 'â€¢ ' + line).join('\n');
      if (value.length + bulleted.length - selection.length <= input.maxLength) {
        input.setRangeText(bulleted, lineStart, end, 'end');
      }
    } else {
      const marker = button.dataset.format === 'bold' ? '**' : '*';
      if (value.length + marker.length * 2 <= input.maxLength) {
        input.setRangeText(marker + value.slice(start, end) + marker, start, end);
        input.setSelectionRange(start + marker.length, end + marker.length);
      }
    }
    input.focus();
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
  byId('login-status').textContent = 'Unlockingâ€¦';
  try {
    const value = await rpc('surg_unlock', { passcode: input.value });
    localStorage.setItem(key, value.token);
    sync();
  } catch (error) {
    byId('login-status').textContent = error.status === 429 ? 'Too many attempts. Try again later.'
      : [400, 401, 403].includes(error.status) ? 'Passcode not accepted.'
      : 'Couldnâ€™t connect. Try again.';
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
