import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { Tooltips } from './tooltip';

createRoot(document.getElementById('root')!).render(<><App /><Tooltips /></>);
