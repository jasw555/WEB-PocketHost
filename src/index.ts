import { runCli } from './launcher';
import { VERSION_LABEL } from './version';
import { registerWebsocket } from './websocket';

if (process.argv[2] === '--version' || process.argv[2] === '-v') {
  console.log(VERSION_LABEL);
} else {
  runCli({ registerWebsocket });
}
