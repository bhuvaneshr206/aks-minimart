/**
 * Server-Sent Events (SSE) broadcaster for real-time product, price, and stock synchronization.
 */
const clients = new Set();

function addSseClient(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`retry: 15000\nevent: connected\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);

  if (process.env.VERCEL) {
    return res.end();
  }

  clients.add(res);
  const keepAlive = setInterval(() => {
    res.write(`: heartbeat\n\n`);
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    clients.delete(res);
  });
}

function broadcastEvent(eventType, payload = {}) {
  const data = JSON.stringify({ ...payload, timestamp: Date.now() });
  for (const client of clients) {
    try {
      client.write(`event: ${eventType}\ndata: ${data}\n\n`);
    } catch (_) {
      clients.delete(client);
    }
  }
}

module.exports = { addSseClient, broadcastEvent };
