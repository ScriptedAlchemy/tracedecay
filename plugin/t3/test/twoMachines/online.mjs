// Records which networks this process can use.
import { networkInterfaces } from 'node:os';

const reach = async url => {
  try {
    return `HTTP ${(await fetch(url, { signal: AbortSignal.timeout(5000) })).status}`;
  } catch (error) {
    return `failed: ${error.cause?.code ?? error.name}`;
  }
};
console.log(JSON.stringify({
  interfaces: Object.keys(networkInterfaces()),
  'https://registry.npmjs.org/': await reach('https://registry.npmjs.org/'),
  'http://1.1.1.1/': await reach('http://1.1.1.1/'),
}));
