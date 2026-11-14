import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import routes from './routes.json';
const codec = {
  mode: 'strict' as const,
  typeSymbol: 'dsh-tarven-plugin#JsonValue',
  create: () => z.json(),
};
export const remote = createTypertRemoteInfo(
  {
    package: 'dsh-tarven-plugin',
    methods: Object.fromEntries(
      Object.values(routes).map((method) => [
        `tarven/${method}`,
        {
          service: 'tarven',
          description: `Tarven ${method}`,
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'input', source: 'json', codec, strictCodec: codec },
          ],
          result: codec,
        },
      ]),
    ),
  } as any,
  z,
);
export default remote;
