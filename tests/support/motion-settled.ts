import { expect, type Locator } from '@playwright/test';

/** Measure resting geometry after real motion, without disabling it or rounding targets.
 * Waits for finite animations and transitions on the control, its descendants
 * (so a container's measured children are at rest) and its ancestors (sheet,
 * popover and page entrances). Indefinite indicators such as spinners never
 * settle and do not move layout, so they are ignored. */
export async function expectMotionSettled(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((element) => {
        const moving = (animations: Animation[]) =>
          animations.some(
            (animation) =>
              animation.effect?.getComputedTiming().iterations !== Infinity &&
              (animation.pending || ['running', 'paused'].includes(animation.playState)),
          );
        if (moving(element.getAnimations({ subtree: true }))) return false;
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement)
          if (moving(ancestor.getAnimations())) return false;
        return true;
      }),
    )
    .toBe(true);
}

/** Minimum touch-target height, measured at rest. Geometry read through an
 * in-flight transform (sheet/popover translate, pressed-button scale) carries
 * float32 rounding, e.g. 43.999969482421875 for a 44 px control. */
export async function expectTapTargetHeight(control: Locator, minimum = 44) {
  await expectMotionSettled(control);
  expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(minimum);
}
