// Node.js OpenClaw client using gateway-client + backend identity
// No browser origin header, so locality should be detected as local

const WebSocket = require('ws');

const GATEWAY_URL = 'ws://127.0.0.1:18789';
const TOKEN = process.env.OPENCLAW_TOKEN || '';

const ws = new WebSocket(GATEWAY_URL);

ws.on('open', () => {
  console.log('[NodeClient] Connected');
  sendConnect();
});

ws.on('message', (data) => {
  const msg = JSON.parse(data);

  // Only log connect-related messages
  if (msg.type === 'event' && msg.event === 'connect.challenge') {
    console.log('[NodeClient] Received connect.challenge');
    sendConnectWithChallenge(msg.payload);
  }

  if (msg.type === 'res' && msg.method === 'connect') {
    if (msg.ok) {
      console.log('[NodeClient] Connect successful, scopes:', msg.payload?.auth?.scopes);
    } else {
      console.log('[NodeClient] Connect failed:', msg.error);
    }
  }

  if (msg.type === 'res' && msg.method === 'chat.send') {
    console.log('[NodeClient] chat.send result:', msg.ok ? 'ok' : msg.error);
  }
});

ws.on('close', (code, reason) => {
  console.log('[NodeClient] Disconnected', code, reason.toString());
});

ws.on('error', (err) => {
  console.error('[NodeClient] Error:', err);
});

function sendConnect() {
  const connectFrame = {
    type: 'req',
    id: Date.now().toString(36),
    method: 'connect',
    params: {
      minProtocol: 4,
      maxProtocol: 4,
      client: {
        id: 'gateway-client',
        version: '0.1.0',
        platform: 'node',
        mode: 'backend'
      },
      auth: {
        token: TOKEN
      },
      role: 'operator',
      scopes: ['operator.read', 'operator.write']
    }
  };

  ws.send(JSON.stringify(connectFrame));
  console.log('[NodeClient] Sent connect frame');
}

function sendConnectWithChallenge(challenge) {
  // Ed25519 signing of the device auth payload (v2/v3) using the device private key
  const crypto = require('crypto');
  const fs = require('fs');
  const path = require('path');

  const deviceData = JSON.parse(fs.readFileSync(path.join(__dirname, 'prime-ui-device.json'), 'utf8'));
  const privateKeyPem = deviceData.privateKeyPem;

  // Build the v2 payload (the gateway tries v3 first, then v2)
  const signedAtMs = Date.now();
  const signatureToken = TOKEN;
  const basePayload = {
    deviceId: deviceData.deviceId,
    clientId: 'gateway-client',
    clientMode: 'backend',
    scopes: ['operator.read', 'operator.write'],
    signedAtMs,
    token: signatureToken,
    nonce: challenge.nonce
  };

  const payloadV2 = JSON.stringify(basePayload);
  const signature = signDevicePayload(privateKeyPem, payloadV2);

  const connectFrame = {
    type: 'req',
    id: Date.now().toString(36),
    method: 'connect',
    params: {
      minProtocol: 4,
      maxProtocol: 4,
      client: {
        id: 'gateway-client',
        version: '0.1.0',
        platform: 'node',
        mode: 'backend'
      },
      auth: {
        token: TOKEN
      },
      role: 'operator',
      scopes: ['operator.read', 'operator.write'],
      device: {
        id: deviceData.deviceId,
        type: 'node',
        label: 'Prime UI (node)',
        publicKey: deviceData.publicKeyPem.split('\n')[1],
        signature: signature
      }
    }
  };

  ws.send(JSON.stringify(connectFrame));
  console.log('[NodeClient] Sent connect with signed device proof (v2 payload)');
}

function signDevicePayload(privateKeyPem, payload) {
  const key = crypto.createPrivateKey(privateKeyPem);
  const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), key);
  return signature.toString('base64url');
}

console.log('[NodeClient] Starting...');