const loadButton = document.getElementById('loadModel');
const status = document.getElementById('modelStatus');
const connectionError = document.getElementById('connectionError');
const form = document.getElementById('chatForm');
const prompt = document.getElementById('prompt');
const send = document.getElementById('sendMessage');
const conversation = document.getElementById('conversation');
let connected = false;
let tools = [];
let requestId = 0;
const history = [];
let listedInstances = [];

async function loadAccountNavigation() {
  try {
    const response = await fetch('/session/user', { headers: { Accept: 'application/json' } });
    if (!response.ok) return;
    const user = await response.json();
    const name = String(user.name || user.user || user.email || '').trim();
    if (!name) return;
    const email = String(user.email || '').trim();
    document.getElementById('authName').textContent = name;
    document.getElementById('authEmail').textContent = email !== name ? email : '';
    document.getElementById('authAvatar').textContent = name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
    document.getElementById('authUser').classList.remove('hidden');
    document.getElementById('adminLink').classList.toggle('hidden', !user.admin);
    document.querySelector('.order-page-menu a[href="/enroll"]').classList.toggle('hidden', !user.admin && user.public_image === false);
  } catch { /* Keep account-only links hidden if the session cannot be loaded. */ }
}

document.getElementById('logoutBtn').addEventListener('click', () => {
  localStorage.removeItem('saashup_auth_user');
  window.location.href = `/logout?rd=${encodeURIComponent(window.location.origin + '/')}`;
});
void loadAccountNavigation();

function message(role, text) {
  const follow = role === 'user' || conversation.getBoundingClientRect().bottom <= window.innerHeight + 120;
  const element = document.createElement('div');
  element.className = `message ${role}`;
  element.textContent = text;
  conversation.append(element);
  if (follow) element.scrollIntoView({ block: 'nearest' });
  return element;
}

async function mcp(method, params = {}) {
  const response = await fetch('/assistant/mcp', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
  });
  if (!response.ok) throw new Error(`SaaShup tools unavailable (HTTP ${response.status}). Sign in and check the MCP configuration.`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || 'MCP request failed');
  return payload.result;
}

async function connectTools() {
  const result = await mcp('tools/list');
  tools = result.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description || tool.name, parameters: tool.inputSchema } }));
  if (!tools.length) throw new Error('No SaaShup tools are available for this account.');

}

function formatToolResult(name, result) {
  let envelope;
  try { envelope = JSON.parse(result.content?.find((item) => item.type === 'text')?.text); } catch { return 'The request failed. Please try again.'; }
  if (result.isError || envelope.status >= 400) return name === 'post_restart' && envelope.status === 504
    ? 'Restart requested, but the container did not become ready before the timeout.'
    : `The request failed (HTTP ${envelope.status || 'unknown'}).`;
  let data;
  try { data = JSON.parse(envelope.body); } catch { data = null; }
  if (name === 'get_instances' || name === 'get_templates') {
    const instances = name === 'get_instances';
    if (!Array.isArray(data) || !data.length) return instances ? 'No instances found.' : 'No templates found.';
    const lines = data.map((item) => {
      const label = instances ? item.instance : item.name;
      const details = instances ? [item.status, item.image] : [item.image, item.version];
      return `• ${typeof label === 'string' && label ? label : '(unnamed)'}${details.filter((value) => typeof value === 'string' && value).map((value) => ` — ${value}`).join('')}`;
    });
    return `${instances ? 'Instances' : 'Templates'}:\n${lines.join('\n')}`;
  }
  if (name === 'get_version') return data?.version ? `SaaShup version: ${data.version}` : 'Version information is unavailable.';
  if (name === 'get_session_user') return data?.email ? `Signed in as ${data.email}.` : 'Account information is unavailable.';
  if (name === 'post_restart' && data?.status === 'finished') return 'Restart completed; the container reported ready.';
  return envelope.status === 202 ? 'Request accepted; the operation may still be running.' : 'Request completed.';
}

async function connectAssistant() {
  loadButton.disabled = true;
  connectionError.classList.add('hidden');
  try {
    await connectTools();
    connected = true;
    connectionError.classList.add('hidden');
    prompt.disabled = false;
    send.disabled = false;
  } catch (error) {
    status.textContent = error.message || 'Could not connect to SaaShup tools.';
    connectionError.classList.remove('hidden');
    loadButton.disabled = false;
  }
}

loadButton.addEventListener('click', connectAssistant);
void connectAssistant();

prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!event.repeat && !send.disabled) form.requestSubmit();
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = prompt.value.trim();
  if (!text || !connected) return;
  prompt.value = '';
  prompt.disabled = true;
  send.disabled = true;
  message('user', text);
  history.push({ role: 'user', content: text });
  const working = message('tool', 'Understanding your request…');
  working.setAttribute('role', 'status');
  working.classList.add('working');
  send.textContent = 'Working…';
  let restartProgress;
  try {
    const decision = window.SaashupConversation.decide(text, { tools: tools.map((tool) => tool.function.name), instances: listedInstances });
    if (decision.answer) {
      working.textContent = 'Activity: No SaaShup request was made.';
      message('assistant', decision.answer);
      history.push({ role: 'assistant', content: decision.answer });
      return;
    }
    const { name, arguments: args } = decision;
    const waitForRestart = name === 'post_restart' && (args.body?.operate_action || 'restart') === 'restart';
    if (waitForRestart) args.body.wait = true;
    const labels = { get_instances: 'Listing instances', get_templates: 'Listing templates', get_version: 'Checking SaaShup version', get_session_user: 'Checking your account', post_restart: `${args.body?.operate_action || 'restart'} instance`, post_delete: 'Deleting instance' };
    const activity = labels[name] || 'Contacting SaaShup';
    working.textContent = `Activity: ${activity}…`;
    restartProgress = waitForRestart ? message('tool', `Restart progress for ${args.body.instance}:\n• Sending restart request and waiting for the container to become ready…`) : null;
    const toolResult = await mcp('tools/call', { name, arguments: args });
    if (name === 'get_instances') {
      listedInstances = [];
      try {
        const envelope = JSON.parse(toolResult.content?.find((item) => item.type === 'text')?.text);
        const instances = JSON.parse(envelope.body);
        if (!toolResult.isError && envelope.status < 400 && Array.isArray(instances)) listedInstances = instances.map((item) => item.instance).filter((value) => typeof value === 'string' && value.trim());
      } catch { /* Leave the list empty when the response is invalid. */ }
    }
    const answer = formatToolResult(name, toolResult);
    let failed = Boolean(toolResult.isError);
    try { failed ||= JSON.parse(toolResult.content?.find((item) => item.type === 'text')?.text).status >= 400; } catch { failed = true; }
    working.textContent = `Activity: ${activity} — ${failed ? 'request failed' : 'response received'}.`;
    if (restartProgress) {
      try {
        const envelope = JSON.parse(toolResult.content?.find((item) => item.type === 'text')?.text);
        const result = JSON.parse(envelope.body);
        const labels = { requested: 'Restart request sent.', ready: 'Container reported ready.', timeout: 'Timed out waiting for the container.' };
        for (const event of result.events || []) if (labels[event]) restartProgress.textContent += `\n• ${labels[event]}`;
      } catch { /* The result message below describes the failure. */ }
      restartProgress.textContent += `\n• ${answer}`;
    }
    message('assistant', answer);
    history.push({ role: 'assistant', content: 'The SaaShup result was shown to the user.' });
  } catch (error) {
    working.textContent = 'Activity: Request failed.';
    if (restartProgress) restartProgress.textContent += '\n• Could not determine the result. Check the instance before retrying.';
    if (history.at(-1)?.role === 'user') history.pop();
    message('error', error.message || 'Something went wrong. Please try again.');
  } finally {
    send.innerHTML = 'Send <span aria-hidden="true">↑</span>';
    prompt.disabled = !connected;
    send.disabled = !connected;
    if (connected) prompt.focus();
  }
});
