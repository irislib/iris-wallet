export interface MintCapabilitySummary {
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  motd?: string;
}

type NutMethodEntry = {
  method?: unknown;
  unit?: unknown;
};

type NutCapabilityBlock = {
  disabled?: unknown;
  methods?: unknown;
};

function isBolt11SatDisabled(nutBlock: unknown): boolean {
  if (!nutBlock || typeof nutBlock !== 'object') return false;
  const block = nutBlock as NutCapabilityBlock;
  if (block.disabled === true) return true;
  if (Array.isArray(block.methods)) {
    const hasBolt11Sat = block.methods.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const candidate = entry as NutMethodEntry;
      return candidate.method === 'bolt11'
        && typeof candidate.unit === 'string'
        && candidate.unit.trim().toLowerCase() === 'sat';
    });
    return !hasBolt11Sat;
  }
  return false;
}

/**
 * Extracts Lightning deposit (NUT-04) / withdrawal (NUT-05) availability and MOTD
 * from a Cashu mint `/v1/info` payload. Leaves flags false when NUT blocks are absent.
 */
export function getMintCapabilitySummary(info: unknown): MintCapabilitySummary {
  if (!info || typeof info !== 'object') {
    return { depositsDisabled: false, withdrawalsDisabled: false };
  }
  const record = info as Record<string, unknown>;
  const nuts = record.nuts && typeof record.nuts === 'object'
    ? (record.nuts as Record<string, unknown>)
    : null;
  const motd = typeof record.motd === 'string' && record.motd.trim()
    ? record.motd.trim()
    : undefined;
  return {
    depositsDisabled: nuts ? isBolt11SatDisabled(nuts['4']) : false,
    withdrawalsDisabled: nuts ? isBolt11SatDisabled(nuts['5']) : false,
    ...(motd ? { motd } : {}),
  };
}
