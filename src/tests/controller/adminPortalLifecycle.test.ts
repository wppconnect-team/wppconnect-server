import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';

import { adminPortalRoutes } from '../../controller/adminPortalController';
import { getResourceMonitor } from '../../controller/resourceController';
import { sessionManager } from '../../core/session/SessionManager';
import { clientsArray } from '../../util/sessionUtil';

jest.mock('../../controller/resourceController', () => ({
  getResourceMonitor: jest.fn(),
}));

describe('admin portal session cleanup lifecycle', () => {
  let server: Server;
  let origin: string;
  const sessionNames = [
    'portal-running',
    'portal-initializing',
    'portal-provider',
  ];
  const killProcess = jest
    .spyOn(process, 'kill')
    .mockImplementation(() => true);

  beforeAll(async () => {
    const app = express();
    app.use((req: any, _res, next) => {
      req.serverOptions = { secretKey: 'portal-test-key' };
      req.logger = { warn: jest.fn(), error: jest.fn() };
      next();
    });
    app.use('/admin', adminPortalRoutes());
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    killProcess.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const session of sessionNames) {
      delete clientsArray[session];
      sessionManager.delete(session);
    }
  });

  afterEach(() => {
    for (const session of sessionNames) {
      delete clientsArray[session];
      sessionManager.delete(session);
    }
  });

  function monitorWith(pids?: number[]) {
    const monitor = {
      clearSessionCache: jest.fn(),
      getSessionUsage: jest.fn().mockResolvedValue({
        chromium: pids ? { pids } : undefined,
      }),
    };
    jest.mocked(getResourceMonitor).mockReturnValue(monitor as any);
    return monitor;
  }

  async function killSession(session: string) {
    return fetch(`${origin}/admin/api/sessions/${session}/kill`, {
      method: 'POST',
      headers: { authorization: 'Bearer portal-test-key' },
    });
  }

  it('closes a running local session through cleanupSession', async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    clientsArray['portal-running'] = {
      status: 'CONNECTED',
      close,
    } as any;
    sessionManager.getOrCreate('portal-running');
    monitorWith([42001]);

    const response = await killSession('portal-running');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: { session: 'portal-running', killed: [42001] },
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(clientsArray['portal-running']).toBeUndefined();
    expect(sessionManager.has('portal-running')).toBe(false);
    expect(killProcess).toHaveBeenCalledWith(42001, 'SIGKILL');
  });

  it('cleans an initializing local session when its browser process exists', async () => {
    clientsArray['portal-initializing'] = {
      status: 'INITIALIZING',
      session: 'portal-initializing',
    } as any;
    sessionManager.getOrCreate('portal-initializing');
    monitorWith([42002]);

    const response = await killSession('portal-initializing');

    expect(response.status).toBe(200);
    expect(clientsArray['portal-initializing']).toBeUndefined();
    expect(sessionManager.has('portal-initializing')).toBe(false);
    expect(killProcess).toHaveBeenCalledWith(42002, 'SIGKILL');
  });

  it('preserves provider state when no local browser process exists', async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    const handle = sessionManager.getOrCreate('portal-provider', 'baileys');
    handle.status = 'CONNECTED';
    handle.adapter = {
      id: 'baileys',
      session: { close },
    } as any;
    const providerClient = { status: 'CONNECTED', provider: 'baileys' };
    clientsArray['portal-provider'] = providerClient as any;
    const monitor = monitorWith();

    const response = await killSession('portal-provider');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: { session: 'portal-provider', killed: [] },
    });
    expect(clientsArray['portal-provider']).toBe(providerClient);
    expect(sessionManager.get('portal-provider')).toBe(handle);
    expect(close).not.toHaveBeenCalled();
    expect(killProcess).not.toHaveBeenCalled();
    expect(monitor.clearSessionCache).toHaveBeenCalledWith('portal-provider');
  });
});
