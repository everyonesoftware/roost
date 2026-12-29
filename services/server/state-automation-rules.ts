export type StateOperator = 'less_than' | 'goes_below' | 'greater_than' | 'goes_above' | 'equal' | 'not_equal' | 'any_change';
export type StateValue = number | boolean;

export function evaluateStateTrigger(
  operator: StateOperator,
  operand: StateValue | null,
  previous: StateValue | undefined,
  value: StateValue,
  waiting: boolean,
): { run: boolean; waiting: boolean } {
  if (typeof operand === 'number' && typeof value === 'number') {
    if (operator === 'less_than') return { run: value < operand, waiting };
    if (operator === 'greater_than') return { run: value > operand, waiting };
    if (operator === 'goes_below' || operator === 'goes_above') {
      const below = operator === 'goes_below';
      const matches = below ? value < operand : value > operand;
      const opposite = below ? value > operand : value < operand;
      return { run: !waiting && matches, waiting: matches || (waiting && !opposite) };
    }
  }
  if (operator === 'any_change') return { run: previous !== undefined && previous !== value, waiting };
  if (operand !== null && typeof previous === typeof operand && typeof value === typeof operand) {
    if (operator === 'equal') return { run: previous !== operand && value === operand, waiting };
    if (operator === 'not_equal') return { run: previous === operand && value !== operand, waiting };
  }
  return { run: false, waiting };
}
