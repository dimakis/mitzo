import { SEAT_ROTATION_PERCENT } from '../lib/cos-seat';

/**
 * Context use of a seat's term, with a tick at the seat's rotation threshold
 * (its rotation policy, 75% by default). Unknown use renders an empty track,
 * never a guessed value.
 */
export function SeatMeter({
  percentage,
  threshold = SEAT_ROTATION_PERCENT,
  size = 'chip',
}: {
  percentage: number | null;
  threshold?: number;
  size?: 'chip' | 'large';
}) {
  const warn = percentage !== null && percentage >= threshold - 10;
  return (
    <span
      className="seat-meter"
      data-size={size}
      data-warn={warn || undefined}
      aria-hidden="true"
      style={{ ['--seat-meter-fill' as string]: `${percentage ?? 0}%` }}
    >
      <i />
      <b style={{ ['--seat-meter-tick' as string]: `${threshold}%` }} />
    </span>
  );
}
