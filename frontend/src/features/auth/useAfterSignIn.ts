import { useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { safeNext } from './next';

/** Where to go after signing in: a safe in-app `next` path, or Home. */
export function useAfterSignIn() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  return useCallback(() => {
    navigate(safeNext(params.get('next')) ?? '/', { replace: true });
  }, [params, navigate]);
}
