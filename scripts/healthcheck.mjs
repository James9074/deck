// Docker asks whether the server in this container answers. Exit 0 when it does.
import http from 'node:http';

const req = http.get({ host: '127.0.0.1', port: Number(process.env.DECK_PORT) || 7433, path: '/healthz', agent: false, timeout: 4000 }, res => process.exit(res.statusCode === 200 ? 0 : 1));
req.on('timeout', () => process.exit(1));
req.on('error', () => process.exit(1));
