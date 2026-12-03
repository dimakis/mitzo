import { SEAT_ROTATION_PERCENT } from '../lib/cos-seat';

/**
 * Context use of a seat's term, with a tick at the rotation threshold (75%).
 * Unknown use renders an empty track, never a guessed value.
 */
export function SeatMeter({
  percentage,
  size = 'chip',
}: {
  percentage: number | null;
  size?: 'chip' | 'large';
}) {
  const warn = percentage !== null && percentage >= SEAT_ROTATION_PERCENT - 10;
  return (
    <span
      className="seat-meter"
      data-size={size}
      data-warn={warn || undefined}
      aria-hidden="true"
      style={{ ['--seat-meter-fill' as string]: `${percentage ?? 0}%` }}
    >
      <i />
      <b style={{ ['--seat-meter-tick' as string]: `${SEAT_ROTATION_PERCENT}%` }} />
    </span>
  );
}
