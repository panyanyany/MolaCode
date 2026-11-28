// @ts-nocheck

import { createRequire } from 'node:module';
import { projectAgyRuntimeEvent } from './agy-runtime';
import { setupOpenCodeRuntime } from './opencode-runtime.ts';
import { setupGenericAgentRuntime } from './genericagent-runtime.ts';
import { setupRelayRuntime } from './relay-runtime.ts';
import { setupHermesRuntime } from './hermes-runtime.ts';
import { classifyAgentRuntimeActivity, classifyOpenCodeRuntimeActivity } from './runtime-activity-classifier.ts';
import { sampleUnknownEvent } from './runtime-activity.ts';

const require = createRequire(import.meta.url);

export function setupRuntimeServices(deps) {
  const { createAgentRuntime } = require('../lib/agent-runtime.js');
  const { createCodexRolloutStore } = require('../lib/codex-rollouts.js');

  const runtime = createAgentRuntime(deps.agentRuntime || {});
  const opencodeRuntime = setupOpenCodeRuntime(deps.opencodeRuntime || {});
  const genericAgentRuntime = setupGenericAgentRuntime(deps.genericAgentRuntime || {});
  const hermesRuntime = setupHermesRuntime(deps.hermesRuntime || {});
  const relayRuntime = setupRelayRuntime(deps.agentRuntime || {}, runtime);
  const codexRollouts = createCodexRolloutStore(deps.codexRollouts || {});
  const plog = typeof deps.plog === 'function' ? deps.plog : null;

  return {
    runtime: {
      ...runtime,
      ...opencodeRuntime,
      ...genericAgentRuntime,
      ...hermesRuntime,
      ...relayRuntime,
      processRuntimeEvent(entry, event, sessionId, options) {
        if (entry?.agent === 'agy') return projectAgyRuntimeEvent(entry, event, sessionId);
        if (entry?.agent === 'relay') return relayRuntime.processRelayEvent(entry, event, sessionId);
        if (entry?.agent === 'hermes') {
          return hermesRuntime.processHermesEvent(entry, event, sessionId);
        }
        if (entry?.agent === 'genericagent') {
          return genericAgentRuntime.processGenericAgentEvent(entry, event, sessionId);
        }
        if (entry?.agent === 'opencode') {
          // options.replay 透传到运行时，让重放的历史事件不触发只该对实时事件生效的看门狗。
          const result = opencodeRuntime.processOpenCodeEvent(entry, event, sessionId, options);
          classifyOpenCodeRuntimeActivity(entry, event, sessionId, {
            plog,
            wsSend: (payloadWs, payload) => (deps.opencodeRuntime?.wsSend || deps.agentRuntime?.wsSend)?.(payloadWs, payload),
          });
          return result;
        }
        const result = runtime.processRuntimeEvent(entry, event, sessionId);
        classifyAgentRuntimeActivity(entry, event, sessionId, {
          plog,
          wsSend: (payloadWs, payload) => (deps.agentRuntime?.wsSend)?.(payloadWs, payload),
          sampleUnknownEvent,
        });
        return result;
      },
    },
    codexRollouts,
  };
}
