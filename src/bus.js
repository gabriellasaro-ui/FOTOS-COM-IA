// Eventos em tempo real para o painel (Server-Sent Events)
const clientes = new Set();

export function addCliente(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': ok\n\n');
  clientes.add(res);
  res.on('close', () => clientes.delete(res));
}

export function broadcast(evento, dados) {
  const msg = `event: ${evento}\ndata: ${JSON.stringify(dados)}\n\n`;
  for (const c of clientes) c.write(msg);
}

setInterval(() => {
  for (const c of clientes) c.write(': ping\n\n');
}, 25000).unref();
