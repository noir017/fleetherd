import {
  ERROR_CODES,
  METHODS,
  parseSessionCallRequest,
  ProtocolError,
  runStdioPlugin,
  SESSIONS_ACTIONS_CAPABILITY,
  SESSIONS_CALL_METHOD,
} from 'fleetherd-gateway-plugin-sdk';

void runStdioPlugin({
  id: 'echo-typescript',
  version: '0.1.0',
  capabilities: {
    required: [SESSIONS_ACTIONS_CAPABILITY],
  },
  handlers: {
    [SESSIONS_CALL_METHOD]: (rawParams) => {
      const { action, params, context } = parseSessionCallRequest(rawParams);
      if (action !== 'echo.say') {
        throw new ProtocolError(ERROR_CODES.METHOD_NOT_FOUND, `unknown session action: ${action}`);
      }
      const raw = typeof params.message === 'string' ? params.message : '';
      const upper = params.upper === true;
      const repeat = typeof params.repeat === 'number' && params.repeat > 0 ? Math.min(params.repeat, 10) : 1;
      const text = upper ? raw.toUpperCase() : raw;
      return {
        echoed: Array.from({ length: repeat }, () => text).join(' '),
        agent: context.agent,
        conversation: context.conversation,
      };
    },
  },
  onInitialized: async (_info, ctx) => {
    try {
      const reply = await ctx.request(METHODS.ping, { payload: 'hello-from-echo-typescript' });
      console.error('[echo-typescript] gateway ping reply:', JSON.stringify(reply));
    } catch (err) {
      console.error('[echo-typescript] gateway ping failed:', err);
    }
  },
  onShutdown: () => {
    console.error('[echo-typescript] shutting down');
  },
});
