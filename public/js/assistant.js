const loadButton = document.getElementById('loadModel');
const status = document.getElementById('modelStatus');
const connectionError = document.getElementById('connectionError');
const form = document.getElementById('chatForm');
const prompt = document.getElementById('prompt');
const send = document.getElementById('sendMessage');
const conversation = document.getElementById('conversation');
const clearChat = document.getElementById('clearChat');
const addProject = document.getElementById('addProject');
const addProjectDialog = document.getElementById('addProjectDialog');
const addProjectForm = document.getElementById('addProjectForm');
const usagePanel = document.getElementById('assistantUsage');
const usageText = document.getElementById('assistantUsageText');
const usageBar = document.getElementById('assistantUsageBar');
let connected = false;
let aiEnabled = false;
let tools = [];
let requestId = 0;
const history = [];
let listedInstances = [];
let historyKey = '';
let chatInProgress = false;
let actionsInProgress = 0;

async function refreshAssistantUsage() {
  if (!aiEnabled) { usagePanel.classList.add('hidden'); return; }
  try {
    const response = await fetch('/assistant/ai/usage', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) throw new Error('Usage unavailable');
    const usage = await response.json();
    if (!Number.isInteger(usage.used) || !Number.isInteger(usage.limit) || usage.limit <= 0 || !Number.isInteger(usage.remaining)) throw new Error('Invalid usage');
    usageBar.max = usage.limit;
    usageBar.value = Math.min(usage.used, usage.limit);
    usageBar.setAttribute('aria-valuetext', `${usage.used} used, ${usage.remaining} remaining`);
    usageText.textContent = `${usage.used} of ${usage.limit} used · ${usage.remaining} left`;
    usagePanel.classList.remove('hidden');
  } catch { usagePanel.classList.add('hidden'); }
}

async function loadAccountNavigation() {
  try {
    const response = await fetch('/session/user', { headers: { Accept: 'application/json' } });
    if (!response.ok) return;
    const user = await response.json();
    addProject.classList.toggle('hidden', user.admin !== true);
    const name = String(user.name || user.user || user.email || '').trim();
    if (!name) return;
    const email = String(user.email || '').trim();
    document.getElementById('authName').textContent = name;
    document.getElementById('authEmail').textContent = email !== name ? email : '';
    document.getElementById('authAvatar').textContent = name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
    document.getElementById('authUser').classList.remove('hidden');
    document.getElementById('adminLink').classList.toggle('hidden', !user.admin);
    document.querySelector('.order-page-menu a[href="/enroll"]').classList.toggle('hidden', !user.admin && user.public_image === false);
    return email;
  } catch { /* Keep account-only links hidden if the session cannot be loaded. */ }
}

document.getElementById('logoutBtn').addEventListener('click', () => {
  localStorage.removeItem('saashup_auth_user');
  window.location.href = `/logout?rd=${encodeURIComponent(window.location.origin + '/')}`;
});
const accountReady = loadAccountNavigation();

function saveHistory() {
  if (!historyKey) return;
  try { sessionStorage.setItem(historyKey, JSON.stringify(history.slice(-30))); } catch { /* Continue without browser storage. */ }
}

function renderAssistantText(element, text) {
  element.replaceChildren();
  const tokens = /\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(\/enroll\)|(^|[\s(])\/enroll(?=$|[\s.,!?):])/g;
  let start = 0;
  for (const match of text.matchAll(tokens)) {
    element.append(document.createTextNode(text.slice(start, match.index) + (match[3] || '')));
    if (match[1] !== undefined) {
      const strong = document.createElement('strong');
      renderAssistantText(strong, match[1]);
      element.append(strong);
    } else {
      const link = document.createElement('a');
      link.href = '/enroll';
      link.textContent = match[2] || '/enroll';
      element.append(link);
    }
    start = match.index + match[0].length;
  }
  element.append(document.createTextNode(text.slice(start)));
}

function message(role, text) {
  const follow = role === 'user' || conversation.getBoundingClientRect().bottom <= window.innerHeight + 120;
  const element = document.createElement('div');
  element.className = `message ${role}`;
  if (role === 'assistant') renderAssistantText(element, text);
  else element.textContent = text;
  conversation.append(element);
  if (follow) element.scrollIntoView({ block: 'nearest' });
  return element;
}

async function showPendingActions() {
  const response = await fetch('/assistant/ai/pending', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (!response.ok) return false;
  const { actions = [] } = await response.json();
  for (const action of actions) {
    if (conversation.querySelector(`[data-action-id="${CSS.escape(action.id)}"]`)) continue;
    const card = message('tool', `${action.description}?`);
    card.dataset.actionId = action.id;
    const controls = document.createElement('div');
    controls.className = 'assistant-action-controls';
    for (const [label, confirm] of [['Confirm', true], ['Cancel', false]]) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = label;
      button.addEventListener('click', async () => {
        actionsInProgress++;
        clearChat.disabled = true;
        controls.querySelectorAll('button').forEach(item => { item.disabled = true; });
        try {
          const result = await fetch('/assistant/ai/action', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: action.id, confirm }) });
          const payload = await result.json();
          const text = !result.ok ? (payload.error || 'The operation failed.') : payload.status === 'cancelled' ? 'Action cancelled.' : payload.status === 'accepted' ? 'Action accepted; it may still be running.' : 'Action completed.';
          card.textContent = `${action.description}: ${text}`;
          history.push({ role: 'assistant', content: `${action.description}: ${text}` });
          saveHistory();
        } catch { card.textContent = `${action.description}: Could not determine the result. Check before retrying.`; }
        finally { actionsInProgress--; clearChat.disabled = chatInProgress || actionsInProgress > 0; }
      });
      controls.append(button);
    }
    card.append(controls);
  }
  return actions.length > 0;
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
    const configResponse = await fetch('/assistant/ai/config', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (configResponse.ok) {
      const ai = await configResponse.json();
      aiEnabled = Boolean(ai.enabled);
      await refreshAssistantUsage();
      const email = await accountReady;
      if (aiEnabled && email) {
        historyKey = `saashup-assistant-history:${email}`;
        try {
          const stored = JSON.parse(sessionStorage.getItem(historyKey) || '[]');
          if (Array.isArray(stored)) for (const item of stored.slice(-30)) {
            if (['user', 'assistant'].includes(item?.role) && typeof item.content === 'string' && item.content.length <= 12000) {
              history.push(item);
              message(item.role, item.content);
            }
          }
        } catch { /* Ignore invalid stored history. */ }
        await showPendingActions();
      }
      document.getElementById('assistantMode').textContent = aiEnabled
        ? `AI provider: ${ai.provider === 'openai' ? 'OpenAI' : 'Anthropic'}. Messages and relevant tool results are sent to the provider. Conversation stays in this browser tab.`
        : 'Basic assistant mode. Configure an AI provider on the server for natural-language responses. Conversation stays in this page session.';
    }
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

addProject.addEventListener('click', async () => {
  addProjectDialog.showModal();
  const select = document.getElementById('projectProfile');
  const field = document.getElementById('projectProfileField');
  const status = document.getElementById('projectInputStatus');
  document.getElementById('uploadProject').disabled = true;
  select.replaceChildren();
  status.textContent = 'Loading profiles…';
  try {
    const response = await fetch('/config', { credentials: 'same-origin' });
    if (!response.ok) throw new Error('Unable to load profiles.');
    const config = await response.json();
    const profiles = Object.keys(config.profiles || {}).sort();
    select.replaceChildren(...(profiles.length > 1 ? [new Option('Select a profile', '')] : []), ...profiles.map(name => new Option(name, name)));
    field.classList.toggle('hidden', profiles.length <= 1);
    select.required = profiles.length > 1;
    select.value = profiles.length === 1 ? profiles[0] : '';
    status.textContent = profiles.length ? '' : 'No profile is available. Configure a profile first.';
    document.getElementById('uploadProject').disabled = !profiles.length;
  } catch (error) { status.textContent = error.message; document.getElementById('uploadProject').disabled = true; }
});
const projectUploadStatus = document.getElementById('projectUploadStatus');
const projectInputStatus = document.getElementById('projectInputStatus');
const projectProgressDialog = document.getElementById('projectProgressDialog');
const projectProgress = document.getElementById('projectProgress');
const projectGitAdvice = document.getElementById('projectGitAdvice');
const closeProjectProgress = document.getElementById('closeProjectProgress');
const uploadProject = document.getElementById('uploadProject');
const retryProjectRepository = document.getElementById('retryProjectRepository');
let projectUploading = false;
let stagedProject = null;
let projectRepositoryReady = false;
let projectProgressKey = '';
document.getElementById('closeProjectDialog').addEventListener('click', () => { if (!projectUploading) addProjectDialog.close(); });
document.getElementById('cancelProjectDialog').addEventListener('click', () => { if (!projectUploading) addProjectDialog.close(); });
addProjectDialog.addEventListener('cancel', event => { if (projectUploading) event.preventDefault(); });
addProjectDialog.addEventListener('close', () => { addProjectForm.reset(); projectInputStatus.textContent = ''; });
projectProgressDialog.addEventListener('cancel', event => { if (projectUploading) event.preventDefault(); });
closeProjectProgress.addEventListener('click', () => { if (!projectUploading) projectProgressDialog.close(); });
projectProgressDialog.addEventListener('close', () => { stagedProject = null; projectRepositoryReady = false; retryProjectRepository.classList.add('hidden'); projectGitAdvice.classList.add('hidden'); projectProgress.value = 0; if (projectProgressKey) { try { sessionStorage.removeItem(projectProgressKey); sessionStorage.removeItem(`${projectProgressKey}:profile`); } catch { /* Continue without browser storage. */ } } });
function projectStatus(message, step) { projectUploadStatus.textContent = message; if (step !== undefined) projectProgress.value = step; }
function projectBusy(busy) { projectUploading = busy; uploadProject.disabled = busy; retryProjectRepository.disabled = busy; closeProjectProgress.disabled = busy; }
async function pollProjectBuild() {
  for (;;) {
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/status`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to check build status.');
    const build = result.build;
    if (build?.status === 'complete') {
      retryProjectRepository.classList.add('hidden');
      return result;
    }
    if (build?.status === 'failed' || build?.status === 'interrupted') throw new Error(build.error || 'Image build failed.');
    if (build?.status !== 'running') throw new Error('No active build was found.');
    projectStatus('Building and publishing the image. This can take a few minutes…', 3);
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}
async function finishProjectRelease(initial) {
  let project = initial;
  if (!project?.release || ['failed', 'interrupted'].includes(project.release.status)) {
    projectStatus('Image published. Creating the version tag and release…', 4);
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/release`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const release = await response.json();
    if (!response.ok) throw new Error(release.error || 'Unable to start the release.');
    project = { release };
  }
  for (;;) {
    if (project.release?.status === 'complete') {
      retryProjectRepository.classList.add('hidden');
      return project;
    }
    if (['failed', 'interrupted'].includes(project.release?.status)) throw new Error(project.release.error || 'Release failed.');
    if (project.release?.status !== 'running') throw new Error('No active release was found.');
    projectStatus('Image published. Creating the version tag and release…', 4);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/status`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    project = await response.json();
    if (!response.ok) throw new Error(project.error || 'Unable to check release status.');
  }
}
async function finishProjectEnrollment(initial) {
  let project = initial;
  if (!project?.enrollment) {
    projectStatus('Release created. Enrolling the image and creating its first instance…', 5);
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/enroll`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: stagedProject.profile || '' }) });
    const enrollment = await response.json();
    if (!response.ok) throw new Error(enrollment.error || 'Unable to start enrollment.');
    project = { enrollment };
  }
  for (;;) {
    const enrollment = project.enrollment;
    if (enrollment?.status === 'complete') {
      retryProjectRepository.classList.add('hidden');
      projectStatus(`Image enrolled and instance created: ${enrollment.dnsName}.${enrollment.webhook === 'failed' ? ' Automatic Forgejo updates could not be configured.' : ''}`, 6);
      projectGitAdvice.classList.remove('hidden');
      return;
    }
    if (['failed', 'interrupted'].includes(enrollment?.status)) throw new Error(enrollment.error || 'Enrollment failed. Check the enrollment page.');
    if (enrollment?.status !== 'running') throw new Error('No active enrollment was found.');
    projectStatus('Enrolling the image and creating its first instance. This can take a few minutes…', 5);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/status`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    project = await response.json();
    if (!response.ok) throw new Error(project.error || 'Unable to check enrollment status.');
  }
}
async function prepareProjectRepository() {
  if (!projectRepositoryReady) {
    projectStatus('Upload checked. Preparing the Forgejo repository…', 1);
    const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/repository`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: stagedProject.profile || '' }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Unable to prepare repository.');
    stagedProject.deployment = result.deployment;
    projectRepositoryReady = true;
  }
  projectStatus('Repository ready. Committing your project files…', 2);
  const response = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/commit`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Unable to commit project.');
  if (stagedProject.preparation?.status === 'needs_information') throw new Error(stagedProject.preparation.notes?.join(' ') || 'This project needs more information before it can be built.');
  projectStatus('Project committed. Starting the image build…', 3);
  const buildResponse = await fetch(`/assistant/projects/${encodeURIComponent(stagedProject.id)}/build`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const build = await buildResponse.json();
  if (!buildResponse.ok) throw new Error(build.error || 'Unable to start the build.');
  await pollProjectBuild();
  const released = await finishProjectRelease();
  await finishProjectDeployment(released);
}
async function finishProjectDeployment(project) {
  if ((project?.deployment || stagedProject.deployment)?.mode === 'update') {
    retryProjectRepository.classList.add('hidden');
    projectStatus(`Image ${project.release?.version || ''} published. Forgejo will notify SaaShup to upgrade existing instances.`, 6);
    projectGitAdvice.classList.remove('hidden');
    return;
  }
  await finishProjectEnrollment(project);
}
retryProjectRepository.addEventListener('click', async () => {
  if (!stagedProject || projectUploading) return;
  projectBusy(true);
  try { await prepareProjectRepository(); }
  catch (error) { projectUploadStatus.textContent = `Project not yet deployed: ${error.message}`; }
  finally { projectBusy(false); }
});
addProjectForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (projectUploading) return;
  const file = document.getElementById('projectArchive').files[0];
  if (!file || !file.name.toLowerCase().endsWith('.zip')) { projectInputStatus.textContent = 'Choose a ZIP file.'; return; }
  if (file.size > 50 * 1024 * 1024) { projectInputStatus.textContent = 'ZIP exceeds the 50 MB upload limit.'; return; }
  const name = document.getElementById('projectName').value.trim();
  const profile = document.getElementById('projectProfile').value;
  if (!profile) { projectInputStatus.textContent = 'Select a profile before deploying.'; return; }
  projectBusy(true);
  addProjectDialog.close();
  projectStatus('Uploading and checking your project…', 0);
  projectProgressDialog.showModal();
  try {
    const response = await fetch(`/assistant/projects/upload?name=${encodeURIComponent(name)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/zip' }, body: file });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(result?.error || `Unable to upload project (HTTP ${response.status}).`);
    if (!result?.id) throw new Error('The server returned an invalid upload response.');
    stagedProject = { ...result, profile };
    if (projectProgressKey) { try { sessionStorage.setItem(`${projectProgressKey}:profile`, profile); } catch { /* Continue without browser storage. */ } }
    projectRepositoryReady = false;
    if (projectProgressKey) { try { sessionStorage.setItem(projectProgressKey, result.id); } catch { /* Continue without browser storage. */ } }
    try { await prepareProjectRepository(); }
    catch (error) { retryProjectRepository.classList.remove('hidden'); projectUploadStatus.textContent = `Project not yet deployed: ${error.message}`; }
  } catch (error) { projectUploadStatus.textContent = error.message || 'Unable to upload project.'; }
  finally { projectBusy(false); }
});
void accountReady.then(async email => {
  if (!email || addProject.classList.contains('hidden')) return;
  projectProgressKey = `saashup-project-progress:${email}`;
  let id;
  try { id = sessionStorage.getItem(projectProgressKey); } catch { return; }
  if (!id) return;
  try {
    const response = await fetch(`/assistant/projects/${encodeURIComponent(id)}/status`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) { sessionStorage.removeItem(projectProgressKey); return; }
    const project = await response.json();
    stagedProject = { id, name: project.name, preparation: project.preparation, deployment: project.deployment, profile: sessionStorage.getItem(`${projectProgressKey}:profile`) || "" };
    projectRepositoryReady = Boolean(project.repositoryReady);
    projectProgressDialog.showModal();
    if (project.build?.status === 'running' || project.build?.status === 'complete') {
      projectBusy(true);
      try { const status = await pollProjectBuild(); if (['failed', 'interrupted'].includes(status.release?.status)) throw new Error(status.release.error || 'Release failed.'); const released = await finishProjectRelease(status); await finishProjectDeployment(released); } finally { projectBusy(false); }
    } else {
      projectBusy(false);
      retryProjectRepository.classList.remove('hidden');
      projectUploadStatus.textContent = project.build?.error || 'Project upload saved. Continue when ready.';
    }
  } catch (error) { projectBusy(false); if (stagedProject) retryProjectRepository.classList.remove('hidden'); projectUploadStatus.textContent = error.message || 'Unable to check project status.'; if (!projectProgressDialog.open) projectProgressDialog.showModal(); }
});

clearChat.addEventListener('click', () => {
  history.length = 0;
  listedInstances = [];
  if (historyKey) { try { sessionStorage.removeItem(historyKey); } catch { /* Continue without browser storage. */ } }
  for (const item of [...conversation.children]) {
    if (!item.querySelector('.assistant-action-controls')) item.remove();
  }
});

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
  chatInProgress = true;
  clearChat.disabled = true;
  message('user', text);
  history.push({ role: 'user', content: text });
  if (aiEnabled) saveHistory();
  const working = message('tool', 'Understanding your request…');
  working.setAttribute('role', 'status');
  working.classList.add('working');
  send.textContent = 'Working…';
  let restartProgress;
  try {
    if (aiEnabled) {
      working.textContent = 'Activity: Thinking…';
      const response = await fetch('/assistant/ai/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: history.slice(-30) }) });
      if (!response.ok || !response.body) {
        let detail = '';
        try { detail = (await response.json()).error; } catch { /* Use generic error. */ }
        throw new Error(detail || 'The AI assistant could not respond. Please try again.');
      }
      const reply = message('assistant', '');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let answer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        answer += decoder.decode(value, { stream: true });
        renderAssistantText(reply, answer);
      }
      answer += decoder.decode();
      const hasPending = await showPendingActions();
      if (!answer.trim() && hasPending) answer = 'Please review the proposed action.';
      if (!answer.trim()) { reply.remove(); throw new Error('The AI provider returned no response. Please try again.'); }
      renderAssistantText(reply, answer);
      working.textContent = 'Activity: Response received.';
      history.push({ role: 'assistant', content: answer });
      saveHistory();
      return;
    }
    const decision = window.SaashupConversation.decide(text, { tools: tools.map((tool) => tool.function.name), instances: listedInstances });
    if (decision.answer) {
      working.textContent = 'Activity: No SaaShup request was made.';
      message('assistant', decision.answer);
      history.push({ role: 'assistant', content: decision.answer });
      return;
    }
    const { name, arguments: args } = decision;
    if (['post_restart', 'post_delete', 'post_create'].includes(name) && !window.confirm(`Confirm ${name.replace('post_', '')} for ${args.body?.instance || 'this instance'}?`)) {
      working.textContent = 'Activity: Action cancelled.';
      message('assistant', 'Action cancelled.');
      history.push({ role: 'assistant', content: 'Action cancelled.' });
      return;
    }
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
    if (aiEnabled) saveHistory();
    message('error', error.message || 'Something went wrong. Please try again.');
  } finally {
    if (aiEnabled) await refreshAssistantUsage();
    send.innerHTML = 'Send <span aria-hidden="true">↑</span>';
    prompt.disabled = !connected;
    send.disabled = !connected;
    chatInProgress = false;
    clearChat.disabled = actionsInProgress > 0;
    if (connected) prompt.focus();
  }
});
