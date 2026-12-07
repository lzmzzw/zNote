export interface CsvOptions {
  delimiter: '' | ',' | ';' | '\t' | '|' | 'custom';
  customDelimiter: string;
  firstRowHeader: boolean;
  skipEmptyLines: boolean;
  escapeChar: '"' | '\\';
}

export function defaultCsvOptions(): CsvOptions {
  return { delimiter: '', customDelimiter: ':', firstRowHeader: true, skipEmptyLines: true, escapeChar: '"' };
}
