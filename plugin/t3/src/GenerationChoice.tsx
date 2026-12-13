import { useFeatureClient } from '@t3tools/plugin-api/feature-client';
import type { WorkspacePanelProps } from '@t3tools/plugin-api/ui';
import { useEffect, useState } from 'react';
import { generationModels, identity } from './schema.ts';

type Scope = WorkspacePanelProps['scope'];
type Models = typeof generationModels.output.Type;

export function selectedModel(form: HTMLFormElement) {
  const values = new FormData(form);
  const instanceId = String(values.get('instance') ?? '').trim();
  const model = String(values.get('model') ?? '').trim();
  switch (values.get('route')) {
    case 'provider': return { instanceId, model, source: 'provider' as const };
    case 'generator': return { instanceId, model };
    default: return undefined;
  }
}

// Mount only inside an open consent form. A list request never starts generation.
export function GenerationChoice({ scope }: { scope: Scope }) {
  const client = useFeatureClient();
  const [provider, setProvider] = useState(true);
  const [models, setModels] = useState<Models | null>();
  const [refresh, setRefresh] = useState(0);
  const [instance, setInstance] = useState('');
  const { environmentId, projectId, threadId } = scope;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setModels(undefined);
    setInstance('');
    void client.invoke(identity, generationModels, {}, {
      scope: { environmentId, projectId, threadId }, signal,
    }).then(reply => {
      if (!signal.aborted) setModels(reply.ok ? reply.value : null);
    }).catch(() => { if (!signal.aborted) setModels(null); });
    return () => controller.abort();
  }, [client, environmentId, projectId, threadId, refresh]);

  const instances = Array.from(new Set(models?.map(choice => choice.instanceId)));
  return <>
    <label>Run with
      <select name="route" value={provider ? 'provider' : 'generator'}
        onChange={event => { setInstance(''); setProvider(event.target.value === 'provider'); }}>
        <option value="provider">Connected T3 provider</option>
        <option value="generator">Configured HTTP text generator</option>
      </select>
    </label>
    {provider ? <>
      <label>Provider instance
        <select name="instance" required value={instance} onChange={event => setInstance(event.target.value)}>
          <option value="">{models === undefined ? 'Loading providers…' :
            models === null ? 'Provider list unavailable' :
            !instances.length ? 'No eligible providers' : 'Choose a provider'}</option>
          {instances.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <label>Model
        <select aria-label="Model" key={instance} name="model" required defaultValue="">
          <option value="">Choose a model</option>
          {models?.filter(choice => choice.instanceId === instance)
            .map(({ model }) => <option key={model} value={model}>{model}</option>)}
        </select>
      </label>
      {models !== undefined && !instances.length && <button type="button"
        onClick={() => setRefresh(n => n + 1)}>Refresh providers</button>}
      <small>T3 uses this provider’s sign-in and settings. Subscription limits or API charges may apply.
        T3 won’t switch to an HTTP generator.</small>
    </> : <>
      <label>Generator instance ID<input name="instance" required maxLength={64} /></label>
      <label>Model name<input name="model" required maxLength={256} /></label>
      <small>Uses the endpoint and credentials configured in T3. A separate API key may be required.</small>
    </>}
  </>;
}
