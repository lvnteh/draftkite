// Pre-launch landing gate: server-side password, session-remembered, landing only.
const request = require('supertest');

describe('landing password gate', () => {
  let app;
  beforeAll(() => {
    process.env.LANDING_PASSWORD = 'Gate-test-pw';
    jest.resetModules();
    app = require('../src/server');
  });
  afterAll(() => { delete process.env.LANDING_PASSWORD; jest.resetModules(); });

  test('locked landing shows the gate, blurs (inerts) the page, never leaks the password', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="site-gate"');
    expect(res.text).toContain('<main inert id="main"');
    expect(res.text).toContain('action="/unlock"');
    expect(res.text).not.toContain('Gate-test-pw');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('wrong password redirects back with an error and stays locked', async () => {
    const agent = request.agent(app);
    const r = await agent.post('/unlock').type('form').send({ password: 'nope' });
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe('/?gate=wrong');
    const page = await agent.get('/?gate=wrong');
    expect(page.text).toContain('Incorrect password');
    expect((await agent.get('/')).text).toContain('class="site-gate"');
  });

  test('correct password unlocks for the session', async () => {
    const agent = request.agent(app);
    const r = await agent.post('/unlock').type('form').send({ password: 'Gate-test-pw' });
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe('/');
    const page = await agent.get('/');
    expect(page.text).not.toContain('class="site-gate"');
    expect(page.text).toContain('<main id="main"');
  });

  test('gate does not apply to admin login or reviewer routes', async () => {
    const login = await request(app).get('/admin/login');
    expect(login.status).toBe(200);
    expect(login.text).not.toContain('site-gate');
  });
});

describe('landing without LANDING_PASSWORD', () => {
  test('serves the page with no gate', async () => {
    delete process.env.LANDING_PASSWORD;
    jest.resetModules();
    const app = require('../src/server');
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('class="site-gate"');
  });
});
