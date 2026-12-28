import { METHODS, runStdioPlugin } from 'fleetherd-gateway-plugin-sdk';

void runStdioPlugin({
  id: 'echo-typescript',
  version: '0.1.0',
  onInitialized: async (_info, { request }) => {
    try {
      const reply = await request(METHODS.ping, { payload: 'hello-from-echo-typescript' });
      console.error('[echo-typescript] gateway ping reply:', JSON.stringify(reply));
    } catch (err) {
      console.error('[echo-typescript] gateway ping failed:', err);
    }
  },
  onShutdown: () => {
    console.error('[echo-typescript] shutting down');
  },
});
