import {createServer, type Server} from 'node:http';
import type {AddressInfo, Socket} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {createSendClient, sendRaw} from '../SESService';

const CLIENT_IDLE_MS = 200;
const SERVER_IDLE_MS = 400;

const ACCEPTED =
  '<SendRawEmailResponse xmlns="http://ses.amazonaws.com/doc/2010-12-01/">' +
  '<SendRawEmailResult><MessageId>ses-message-id</MessageId></SendRawEmailResult></SendRawEmailResponse>';

/**
 * Stands in for SES at the moment it closes an idle connection: a request that arrives on a
 * connection idle for longer than the limit gets no answer, only the end of the connection. Like
 * SES, it does not announce the limit in a `Keep-Alive` header.
 */
describe('SES send client connections', () => {
  let server: Server;
  let clients: ReturnType<typeof createSendClient>[];
  let responseDelay: number;
  /** The connection of each request the server received */
  let sockets: Socket[];

  beforeEach(async () => {
    const idleSince = new Map<Socket, number>();
    clients = [];
    sockets = [];
    responseDelay = 0;
    server = createServer((req, res) => {
      const {socket} = req;
      sockets.push(socket);
      if (Date.now() - (idleSince.get(socket) ?? Infinity) > SERVER_IDLE_MS) {
        socket.destroy();
        return;
      }
      req.resume();
      setTimeout(() => {
        idleSince.set(socket, Date.now());
        // Set by hand, so that Node adds no `Keep-Alive: timeout=` next to it
        res.setHeader('Connection', 'keep-alive');
        res.end(ACCEPTED);
      }, responseDelay);
    });
    server.keepAliveTimeout = 0;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    clients.forEach(client => client.destroy());
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  /** A send function on a client of its own, with the given idle limit or the default */
  const sender = (idleSocketTimeout?: number) => {
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = createSendClient({idleSocketTimeout, endpoint});
    clients.push(client);
    return () => sendRaw({source: 'from@example.com', destination: 'to@example.com', raw: 'Subject: Test'}, client);
  };

  it('reuses a connection between sends in quick succession', async () => {
    const send = sender();
    await send();
    await send();

    expect(sockets).toHaveLength(2);
    expect(sockets[1]).toBe(sockets[0]);
  });

  it('sends on a new connection once the idle limit has passed', async () => {
    const send = sender(CLIENT_IDLE_MS);
    await send();
    await sleep(SERVER_IDLE_MS + 100);

    await expect(send()).resolves.toEqual({messageId: 'ses-message-id'});
    expect(sockets).toHaveLength(2);
    expect(sockets[1]).not.toBe(sockets[0]);
  });

  it('would lose the message on a connection kept past the limit of the server', async () => {
    const send = sender(0);
    await send();
    await sleep(SERVER_IDLE_MS + 100);

    await expect(send()).rejects.toMatchObject({code: 'ECONNRESET'});
  });

  it('does not cut off a request that takes longer than the idle limit', async () => {
    const send = sender(CLIENT_IDLE_MS);
    responseDelay = CLIENT_IDLE_MS * 3;

    // On a new connection, then on the same one
    await expect(send()).resolves.toEqual({messageId: 'ses-message-id'});
    await expect(send()).resolves.toEqual({messageId: 'ses-message-id'});
  });
});
