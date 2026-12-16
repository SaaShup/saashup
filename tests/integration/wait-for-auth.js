// Docker can start SaaShup before Keycloak has imported its realm. Wait for
// SaaShup's login endpoint to complete OIDC discovery before any tests run.
module.exports = async function waitForAuth(config) {
  const baseURL = config.projects[0].use.baseURL;
  const deadline = Date.now() + 90_000;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL('/login', baseURL), {
        redirect: 'manual', signal: AbortSignal.timeout(3000),
      });
      const location = response.headers.get('location') || '';
      if (response.status === 302 && location.includes('/protocol/openid-connect/auth')) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`SaaShup login did not become ready at ${baseURL} within 90 seconds (${lastError}). Check the SaaShup and Keycloak integration logs.`);
};
