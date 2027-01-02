import {
  SEAT_WORKER_ROTATION_COMPACTIONS_MAX,
  SEAT_WORKER_ROTATION_COMPACTIONS_MIN,
  type SeatWorkerRotationPolicy,
} from '@mitzo/protocol';
import {
  WORKER_CONTEXT_MAX,
  WORKER_CONTEXT_MIN,
  workerRotationWarnings,
} from '../lib/worker-rotation-policy';

/**
 * Edit seat → Worker rotation (decision 9: any whole percentage the operator
 * picks). The inputs carry the schema bounds, so the form cannot submit
 * outside them; the server refuses anything else with `seat_invalid` and the
 * form keeps the draft. The compaction limit catches open models whose
 * context reading is wrong (Telos S9).
 */
export function SeatWorkerRotationFields({
  value,
  onChange,
}: {
  value: SeatWorkerRotationPolicy;
  onChange: (value: SeatWorkerRotationPolicy) => void;
}) {
  const off = value.mode === 'off';
  const warnings = off ? [] : workerRotationWarnings(value.contextPercent);
  return (
    <fieldset className="seat-fieldset">
      <legend>Worker rotation</legend>
      <div className="seat-inline-form">
        <label className="seat-field" htmlFor="seat-edit-worker-rotation">
          <span>Worker rotation</span>
          <select
            id="seat-edit-worker-rotation"
            value={value.mode}
            onChange={(event) =>
              onChange({ ...value, mode: event.target.value as SeatWorkerRotationPolicy['mode'] })
            }
          >
            <option value="auto">Automatically</option>
            <option value="manual">When I start it</option>
            <option value="off">Off</option>
          </select>
        </label>
        <label className="seat-field" htmlFor="seat-edit-worker-context">
          <span>Worker context limit (%)</span>
          <input
            id="seat-edit-worker-context"
            type="number"
            inputMode="numeric"
            min={WORKER_CONTEXT_MIN}
            max={WORKER_CONTEXT_MAX}
            step={1}
            required
            disabled={off}
            value={Number.isFinite(value.contextPercent) ? value.contextPercent : ''}
            onChange={(event) => onChange({ ...value, contextPercent: event.target.valueAsNumber })}
          />
        </label>
        <label className="seat-field" htmlFor="seat-edit-worker-compactions">
          <span>Or after compactions</span>
          <input
            id="seat-edit-worker-compactions"
            type="number"
            inputMode="numeric"
            min={SEAT_WORKER_ROTATION_COMPACTIONS_MIN}
            max={SEAT_WORKER_ROTATION_COMPACTIONS_MAX}
            step={1}
            required
            disabled={off}
            value={Number.isFinite(value.compactions) ? value.compactions : ''}
            onChange={(event) => onChange({ ...value, compactions: event.target.valueAsNumber })}
          />
        </label>
      </div>
      <small className="workspace-muted">
        Claude workers always rotate after their first compaction. The count is for other models:
        some report their context wrongly and compact well below the limit.
      </small>
      {warnings.map((warning) => (
        <small key={warning} className="cos-seat-warning" role="note">
          {warning}
        </small>
      ))}
    </fieldset>
  );
}
