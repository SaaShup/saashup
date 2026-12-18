'use strict';
const endpoint = document.getElementById('endpoint');
const status = document.getElementById('status');
const search = document.getElementById('search');
const container = document.getElementById('tools');
endpoint.textContent = `${location.origin}/mcp`;
let tools = [];
function render() {
  container.replaceChildren();
  const query = search.value.trim().toLowerCase();
  const matches = tools.filter(tool => `${tool.name} ${tool.description}`.toLowerCase().includes(query));
  status.textContent = `${matches.length} tool${matches.length === 1 ? '' : 's'}`;
  for (const tool of matches) {
    const item = document.createElement('details');
    const title = document.createElement('summary'); title.textContent = tool.name;
    const access = document.createElement('span'); access.className = 'access'; access.textContent = tool.access;
    const description = document.createElement('p'); description.textContent = tool.description || '';
    item.append(title, access, description);
    if (tool.available === false) {
      const notice = document.createElement('p'); notice.textContent = 'Available only when the integration publisher is configured.'; item.append(notice);
    }
    const heading = document.createElement('h3'); heading.textContent = 'Input parameters';
    const schema = document.createElement('pre'); schema.textContent = JSON.stringify(tool.inputSchema, null, 2);
    item.append(heading, schema); container.append(item);
  }
}
search.addEventListener('input', render);
fetch('/mcp-tools.json').then(response => {
  if (!response.ok) throw new Error('Unable to load MCP tools.');
  return response.json();
}).then(data => { tools = data.tools; render(); }).catch(() => { status.textContent = 'Unable to load MCP tools. Please try again later.'; });
