import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { signOut, userName } from './auth';
import { NotFound } from './components/ui';
import { ConfigPage, ConfigsList } from './pages/Configs';
import { RunDetail } from './pages/RunDetail';
import { RunFormPage } from './pages/RunForm';
import { RunsList } from './pages/RunsList';

export function App() {
  const { pathname } = useLocation();
  const onConfigs = pathname.startsWith('/configs');
  const onRuns = pathname === '/' || pathname.startsWith('/runs');
  return (
    <>
      <header className="top">
        <Link to="/" className="brand">
          <span className="mark" aria-hidden="true"><i /></span>
          <span>Giskard <span className="brand-sub">Workbench</span></span>
        </Link>
        <nav className="sections" aria-label="Sections">
          <Link to="/" aria-current={onRuns ? 'page' : undefined}>Runs</Link>
          <Link to="/configs" aria-current={onConfigs ? 'page' : undefined}>Configs</Link>
        </nav>
        <span className="grow" />
        <span className="mono dim">{userName()}</span>
        <button type="button" className="btn sm" onClick={() => signOut()}>Sign out</button>
      </header>
      <main className="page">
        <Routes>
          <Route path="/" element={<RunsList />} />
          <Route path="/runs/new" element={<RunFormPage mode="create" />} />
          <Route path="/runs/:id" element={<RunDetail />} />
          <Route path="/runs/:id/edit" element={<RunFormPage mode="edit" />} />
          <Route path="/configs" element={<ConfigsList />} />
          <Route path="/configs/new" element={<ConfigPage mode="create" />} />
          <Route path="/configs/:id" element={<ConfigPage mode="edit" />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}
