import { Agent, setGlobalDispatcher } from 'undici';
import { Resolver } from 'node:dns';

// The MCP server is currently deployed on a VPS that has
//   /etc/hosts:  127.0.0.1  sariea.com
// (a leftover from a local WordPress dev install on the same box).
// That loopback breaks all our outbound calls to https://sariea.com/api —
// fetch() ends up hitting a local nginx vhost serving an expired cert
// instead of the real Hostinger-hosted backend.
//
// Rather than touch /etc/hosts (other tenants on the same VPS rely on
// it), we install a process-wide undici dispatcher that resolves DNS via
// Cloudflare 1.1.1.1 / Google 8.8.8.8 instead of the local nsswitch
// stack. This bypasses /etc/hosts entirely for fetch() calls from this
// Node process while leaving the rest of the system alone.
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']);

// undici's connect calls lookup with `{ all: true }` and expects the
// callback to receive an array of `{ address, family }` objects. We
// also handle the legacy single-result form just in case.
function lookup(
  hostname: string,
  opts: any,
  cb: (err: NodeJS.ErrnoException | null, addressOrList?: any, family?: number) => void,
) {
  resolver.resolve4(hostname, (err4, v4) => {
    if (!err4 && v4 && v4.length > 0) {
      if (opts.all) cb(null, v4.map((a) => ({ address: a, family: 4 })));
      else cb(null, v4[0], 4);
      return;
    }
    resolver.resolve6(hostname, (err6, v6) => {
      if (!err6 && v6 && v6.length > 0) {
        if (opts.all) cb(null, v6.map((a) => ({ address: a, family: 6 })));
        else cb(null, v6[0], 6);
        return;
      }
      const e = err4 ?? err6 ?? Object.assign(new Error('no DNS results'), { code: 'ENOTFOUND' });
      cb(e as NodeJS.ErrnoException);
    });
  });
}

setGlobalDispatcher(
  new Agent({
    connect: { lookup },
  }),
);
