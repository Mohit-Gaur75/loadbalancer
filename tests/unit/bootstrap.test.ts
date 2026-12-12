import { describe, expect, it } from 'vitest';

import { getAppMetadata } from '../../src/index.js';

describe('bootstrap', () => {
  it('returns valid NexusLB metadata for the active Node.js runtime', () => {
    const metadata = getAppMetadata();

    expect(metadata.name).toBe('NexusLB');
    expect(metadata.version).toBe('0.1.0');
    expect(metadata.nodeVersion).toBe(process.version);
  });
});
