import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider, createHashRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { ErrorBoundary, FeedbackHost, installGlobalErrorHandlers } from './components/Feedback';
import { pruneRecovery } from './safety/recovery';
import './index.css';

installGlobalErrorHandlers();
pruneRecovery();

const qc = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } } });

// A data router (rather than <HashRouter>) so forms can block leaving with unsaved changes.
// App keeps its own <Routes>, so routes are still declared in App.tsx.
const router = createHashRouter([
  {
    path: '*',
    element: (
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    ),
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
      <FeedbackHost />
    </QueryClientProvider>
  </StrictMode>,
);
