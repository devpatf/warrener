import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import { ApiError } from './api/client';
import { AuthProvider, useAuth } from './core/auth';
import { ThemeProvider } from './core/theme';
import { I18nProvider } from './i18n';
import { router } from './router';
import { ConfirmProvider } from './ui/Dialog';
import { ToastProvider } from './ui/Toast';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && count < 2,
    },
  },
});

function Localised() {
  const { user } = useAuth();
  return (
    <I18nProvider userLocale={user?.locale}>
      <ToastProvider>
        <ConfirmProvider>
          <RouterProvider router={router} />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <Localised />
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
