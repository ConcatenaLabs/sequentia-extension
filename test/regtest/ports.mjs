// Ports for the regtest suites. With PORT_MIN and PORT_MAX set, every port is
// taken from that range, in order, skipping any already bound; without them the
// system chooses. Sessions sharing a machine each get their own range.
import net from 'node:net';

const PORT_MIN = Number(process.env.PORT_MIN || 0), PORT_MAX = Number(process.env.PORT_MAX || 0);
let nextPort = PORT_MIN;

function bindable(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(port, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

export async function freePort() {
  if (!PORT_MIN) return bindable(0);
  while (nextPort <= PORT_MAX) {
    const p = await bindable(nextPort++);
    if (p) return p;
  }
  throw new Error(`no free port left in ${PORT_MIN}-${PORT_MAX}`);
}
