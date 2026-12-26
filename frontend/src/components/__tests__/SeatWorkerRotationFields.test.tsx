// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import type { SeatWorkerRotationPolicy } from '@mitzo/protocol';
import { SeatWorkerRotationFields } from '../SeatWorkerRotationFields';
import {
  describeWorkerRotation,
  workerContextText,
  workerRotationPolicy,
  workerRotationWarnings,
} from '../../lib/worker-rotation-policy';

// Worker rotation editor (docs/features/worker-rotation.md, "Seat setting"):
// bounds on the inputs themselves, the warning above 80% and the landing line
// from 85%, and the compaction limit for open models (Telos S9).
afterEach(cleanup);

function Harness({
  initial,
  onChange,
}: {
  initial: SeatWorkerRotationPolicy;
  onChange?: (value: SeatWorkerRotationPolicy) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <SeatWorkerRotationFields
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
    />
  );
}

describe('workerRotationWarnings', () => {
  it('warns above 80% and adds the landing line from 85%', () => {
    expect(workerRotationWarnings(80)).toEqual([]);
    expect(workerRotationWarnings(81)).toEqual([
      'Above 80%, the flush turn itself uses context, so a worker may compact before it finishes handing over.',
    ]);
    expect(workerRotationWarnings(85)).toHaveLength(2);
    expect(workerRotationWarnings(85)[1]).toBe(
      'At 85% or above, a called landing no longer delays rotation.',
    );
  });

  it('describes each mode with both triggers', () => {
    expect(describeWorkerRotation({ mode: 'auto', contextPercent: 65, compactions: 10 })).toBe(
      'Automatic at 65% context, or after 1 compaction on Claude and 10 on other models, at an idle boundary once the worker has run 30 minutes. Its PRs, Watches and timers move to the successor; the worker becomes read-only.',
    );
    expect(describeWorkerRotation({ mode: 'manual', contextPercent: 70, compactions: 3 })).toBe(
      'You start each rotation (Rotate in Workers, or Needs you); Mitzo shows it as due at 70% context, or after 1 compaction on Claude and 3 on other models.',
    );
    expect(describeWorkerRotation({ mode: 'off', contextPercent: 65, compactions: 10 })).toBe(
      'Off: workers are never rotated automatically. Context and compactions stay visible, and Rotate still works.',
    );
  });
});

describe('workerRotationPolicy', () => {
  it('fills the default for a seat from an older server', () => {
    expect(workerRotationPolicy({})).toEqual({ mode: 'auto', contextPercent: 65, compactions: 10 });
    expect(workerRotationPolicy({ workerRotation: null }).compactions).toBe(10);
    expect(workerRotationPolicy({ workerRotation: { mode: 'off', contextPercent: 70 } })).toEqual({
      mode: 'off',
      contextPercent: 70,
      compactions: 10,
    });
  });
});

describe('workerContextText', () => {
  it('shows the count the rule uses against that worker’s own limit', () => {
    // The chat compacted 7 times in all; only those since activation count.
    expect(
      workerContextText({ percent: 58, compactions: 7 }, { compactions: 3, compactionLimit: 10 }),
    ).toBe('58% context · 3 of 10 compactions');
    // A Claude worker rotates after its first compaction, whatever the seat's limit.
    expect(
      workerContextText({ percent: 41, compactions: 0 }, { compactions: 0, compactionLimit: 1 }),
    ).toBe('41% context · 0 of 1 compaction');
  });
  it('claims no limit it was not given, and never a guessed zero', () => {
    expect(workerContextText({ percent: 58, compactions: 3 }, undefined)).toBe(
      '58% context · 3 compactions',
    );
    expect(workerContextText({ percent: 58, compactions: 1 }, { compactions: null })).toBe(
      '58% context · 1 compaction',
    );
    expect(workerContextText({ percent: null, compactions: null }, undefined)).toBe(
      'Context not reported · compactions not reported',
    );
    expect(workerContextText(null, undefined)).toBe('Context unknown');
  });
});

describe('SeatWorkerRotationFields', () => {
  it('carries the schema bounds on its inputs', () => {
    render(<Harness initial={{ mode: 'auto', contextPercent: 65, compactions: 10 }} />);
    const context = screen.getByLabelText('Worker context limit (%)');
    expect(context).toHaveProperty('min', '50');
    expect(context).toHaveProperty('max', '90');
    expect(context).toHaveProperty('step', '1');
    expect(context).toHaveProperty('required', true);
    const compactions = screen.getByLabelText('Or after compactions');
    expect(compactions).toHaveProperty('min', '1');
    expect(compactions).toHaveProperty('max', '50');
    expect(compactions).toHaveProperty('step', '1');
  });

  it('shows the warning at 81, hides it at 80, and adds the landing line from 85', () => {
    render(<Harness initial={{ mode: 'auto', contextPercent: 80, compactions: 10 }} />);
    const context = screen.getByLabelText('Worker context limit (%)');
    expect(screen.queryByText(/the flush turn itself uses context/)).toBeNull();
    fireEvent.change(context, { target: { value: '81' } });
    expect(screen.getByText(/the flush turn itself uses context/)).toBeTruthy();
    expect(screen.queryByText(/a called landing no longer delays rotation/)).toBeNull();
    fireEvent.change(context, { target: { value: '85' } });
    expect(screen.getByText(/a called landing no longer delays rotation/)).toBeTruthy();
  });

  it('edits the mode, threshold and compaction limit as whole numbers', () => {
    const onChange = vi.fn();
    render(
      <Harness
        initial={{ mode: 'auto', contextPercent: 65, compactions: 10 }}
        onChange={onChange}
      />,
    );
    fireEvent.change(screen.getByLabelText('Worker rotation'), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('Or after compactions'), { target: { value: '4' } });
    expect(onChange).toHaveBeenLastCalledWith({
      mode: 'manual',
      contextPercent: 65,
      compactions: 4,
    });
  });

  it('keeps the thresholds visible but disabled when rotation is off', () => {
    render(<Harness initial={{ mode: 'off', contextPercent: 65, compactions: 10 }} />);
    expect(screen.getByLabelText('Worker context limit (%)')).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Or after compactions')).toHaveProperty('disabled', true);
  });
});
