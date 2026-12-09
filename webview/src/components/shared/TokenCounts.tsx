interface Props {
  tokens?: { input: number; output: number };
  showZero?: boolean;
}

export function TokenCounts({ tokens, showZero = false }: Props) {
  if (!tokens || !(tokens.input > 0 || tokens.output > 0)) return null;

  const showInput = showZero || tokens.input > 0;
  const showOutput = showZero || tokens.output > 0;
  return (
    <>
      {showInput && <>{tokens.input.toLocaleString()} <span role="img" aria-label="Input tokens" title="Input tokens">↓</span></>}
      {showInput && showOutput && ' '}
      {showOutput && <>{tokens.output.toLocaleString()} <span role="img" aria-label="Output tokens" title="Output tokens">↑</span></>}
      {' '}
    </>
  );
}
