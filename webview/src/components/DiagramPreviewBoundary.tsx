import { Component, type ReactNode } from 'react';

export class DiagramPreviewBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <><p role="status">Preview unavailable. Showing the existing diagram.</p>{this.props.fallback}</> : this.props.children;
  }
}
