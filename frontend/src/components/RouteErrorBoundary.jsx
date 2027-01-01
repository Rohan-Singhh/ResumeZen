import { Component } from 'react';

/**
 * Last line of defence for a page that fails to load or throws while rendering.
 *
 * Without a boundary React unmounts the entire tree on an uncaught error and
 * the visitor is left with an empty page. This keeps something on screen and
 * offers the one action that fixes almost every case: loading the page again.
 */
export default class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error('A page failed to render:', error);
  }

  componentDidUpdate(previous) {
    // Navigating elsewhere is a fresh start: try rendering again.
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="flex min-h-screen flex-col items-center justify-center gap-4 bg-surface-void px-6 text-center text-ink">
        <h1 className="t-h3">This page did not load.</h1>
        <p className="t-body max-w-prose text-ink-muted">
          The site may have been updated while this tab was open. Loading it again usually fixes it.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-md bg-paper px-5 py-3 text-sm font-medium text-paper-ink"
        >
          Reload the page
        </button>
      </div>
    );
  }
}
