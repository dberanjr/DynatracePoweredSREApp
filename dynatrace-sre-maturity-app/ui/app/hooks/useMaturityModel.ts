import { useMemo } from "react";
import { useDql } from "./useDql";
import { DEFAULT_MODEL, MATURITY_MODEL_QUERY, parseModelRows, type MaturityModel } from "../queries/maturityQueries";

export interface UseMaturityModel {
  /** The customer's model, or the built-in one when the table is missing, empty or has a mistake. */
  model: MaturityModel;
  /** What is wrong with the table, when it has a mistake (the built-in model is used meanwhile). */
  errors: string[];
  /** True when a customer table is in use. */
  custom: boolean;
  /** True until the table has been read (once), so pages do not briefly score with the wrong model. */
  isLoading: boolean;
}

/**
 * Reads /lookups/dtsrepoweredapp/maturity_model and turns it into the maturity model the pages score with.
 * A table that does not exist is normal (nothing has been customised): it gives the built-in model, no error.
 */
export function useMaturityModel(): UseMaturityModel {
  const { data, isLoading, error } = useDql({ query: MATURITY_MODEL_QUERY });
  return useMemo(() => {
    if (isLoading) return { model: DEFAULT_MODEL, errors: [], custom: false, isLoading: true };
    if (error) return { model: DEFAULT_MODEL, errors: [], custom: false, isLoading: false };
    const parsed = parseModelRows(data?.records ?? []);
    return { ...parsed, isLoading: false };
  }, [data, isLoading, error]);
}
