import type { HandoffConfig } from '../config.js';
import type { OutputCompressor } from '../types.js';
import { createDefaultCompressor } from './default.js';
import { createExternalCompressor } from './external.js';
import { createRtkCompressor } from './rtk.js';

/**
 * Instantiates the active OutputCompressor from a resolved `HandoffConfig`.
 */
export function createCompressorFromConfig(config: HandoffConfig): OutputCompressor {
  const fallback = createDefaultCompressor();

  switch (config.compressor.mode) {
    case 'builtin':
      return fallback;
    case 'rtk-log':
      return createRtkCompressor({
        mode: 'rtk-log',
        rtkPath: config.compressor.rtkPath,
        minLinesForRtk: config.compressor.minLinesForRtk,
        timeoutMs: config.compressor.timeoutMs,
        fallback,
      });
    case 'rtk-summary':
      return createRtkCompressor({
        mode: 'rtk-summary',
        rtkPath: config.compressor.rtkPath,
        minLinesForRtk: config.compressor.minLinesForRtk,
        timeoutMs: config.compressor.timeoutMs,
        fallback,
      });
    case 'external':
      return config.compressor.externalCommand.length > 0
        ? createExternalCompressor(config.compressor.externalCommand, {
            timeoutMs: config.compressor.timeoutMs,
            fallback,
          })
        : fallback;
  }
}
