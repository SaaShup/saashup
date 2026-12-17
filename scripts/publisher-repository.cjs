const repositoryName = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
async function ensureRepository({ name, token, fetchImpl = fetch, baseUrl = 'http://127.0.0.1:3003' }) {
  if (typeof name !== 'string' || name.length > 100 || !repositoryName.test(name)) throw Object.assign(new Error('Invalid repository name.'), { status: 400 });
  const headers = { authorization: `token ${token}`, 'content-type': 'application/json' };
  const repoUrl = `${baseUrl}/api/v1/repos/integration-publisher/${encodeURIComponent(name)}`;
  const request = (url, options = {}) => fetchImpl(url, { ...options, headers, signal: AbortSignal.timeout(15000) });
  let response = await request(repoUrl);
  let created = false;
  if (response.status === 404) {
    response = await request(`${baseUrl}/api/v1/user/repos`, { method: 'POST', body: JSON.stringify({ name, private: true, auto_init: false }) });
    if (response.status === 201) created = true;
    else if (response.status === 409 || response.status === 422) response = await request(repoUrl);
    else throw Object.assign(new Error('Could not create the Forgejo repository.'), { status: 502 });
  }
  if (response.status !== 200 && response.status !== 201) throw Object.assign(new Error('Could not access the Forgejo repository.'), { status: 502 });
  let repo = await response.json();
  if (repo.private !== true || repo.permissions?.push === false) throw Object.assign(new Error('The existing repository must be private and writable.'), { status: 409 });
  if (created && repo.has_actions !== false) {
    response = await request(repoUrl, { method: 'PATCH', body: JSON.stringify({ has_actions: false }) });
    if (response.status !== 200) throw Object.assign(new Error('Could not disable Forgejo Actions on the new repository.'), { status: 502 });
    repo = await response.json();
  }
  if (repo.has_actions !== false) throw Object.assign(new Error('Forgejo Actions must be disabled on the repository.'), { status: 409 });
  if (repo.private !== true || repo.permissions?.push === false) throw Object.assign(new Error('The repository must be private and writable.'), { status: 409 });
  return { name, created };
}
module.exports = { ensureRepository };
