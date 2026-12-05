const TV_SYMBOL_ALIASES: Record<string, string> = {
  ICICIPRULI: 'ICICILIFE',
  ZOMATO: 'ETERNAL',
  MCDOWELL_N: 'UNITDSPR',
  'MCDOWELL-N': 'UNITDSPR',
  ADANITRANS: 'ADANIENSOL',
  MINDTREE: 'LTIM',
  BAJAJ_AUTO: 'BAJAJ-AUTO',
  NAM_INDIA: 'NAM-INDIA',
  NIFTY_MID_SELECT: 'CNXMIDCAP',
  CNXFINANCE: 'CNXFINANCE',
  FINNIFTY: 'CNXFINANCE',
  MIDCPNIFTY: 'NIFTY_MID_SELECT',
};

export function getTradingViewSymbol(symbol: string): string {
  const clean = symbol.replace(/1!$/, '').trim().toUpperCase();
  return TV_SYMBOL_ALIASES[clean] || clean.replace(/_/g, '-');
}

export function getTradingViewUrl(symbol: string): string {
  const tvSym = getTradingViewSymbol(symbol);
  return `https://www.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(tvSym)}`;
}
