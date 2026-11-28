/**
 * The Num1 mark: three blocks that make a "1". Every place the front page draws the brand goes
 * through this one component, and `app/(front)/icon.svg`, the tab's icon, draws the same shapes.
 *
 * The path is the mark alone, taken from the supplied `num1.svg` (a black square with the mark
 * cut out of it), so it can be filled in any colour. It is in that file's coordinates: a 1254-unit
 * square drawn at a tenth of the path's units with y flipped, which the `<g>` below reproduces, and
 * the view box is cropped to the mark's own bounds (301–968 across, 281–948 down).
 *
 * `tile` draws it light on an ink square, as the bar and the footer do; without it the mark is
 * drawn in `currentColor`, as the product window's sidebar does.
 */
const MARK =
  "M6398 9681 c64 -39 265 -168 582 -374 80 -52 206 -134 281 -182 84 -55 145 -102 160 -123 l24 -36 3 -808 c1 -444 0 -808 -4 -808 -10 0 -36 17 -549 344 -258 165 -505 321 -547 348 l-77 48 -193 -123 c-106 -68 -251 -161 -323 -207 -366 -235 -631 -403 -642 -407 -10 -4 -13 158 -13 791 0 764 1 798 19 834 27 53 40 63 301 232 129 84 355 231 501 326 146 95 281 177 300 183 55 16 105 6 177 -38z m-129 -2726 c1 -440 -2 -818 -5 -840 -6 -39 -10 -42 -218 -178 -116 -77 -355 -234 -531 -350 -595 -391 -663 -435 -669 -429 -3 3 -6 362 -6 798 0 764 1 794 20 857 42 136 45 138 890 686 239 156 451 293 470 306 l35 22 6 -36 c4 -20 7 -396 8 -836z m1587 -145 c99 -69 265 -183 368 -255 319 -221 897 -625 942 -658 24 -18 75 -54 115 -82 125 -86 303 -217 332 -244 16 -14 37 -43 48 -63 18 -36 19 -68 19 -760 0 -853 10 -776 -122 -861 -46 -29 -360 -226 -697 -438 l-615 -384 -81 0 -81 0 -114 71 c-210 130 -551 339 -930 569 -206 125 -410 249 -454 275 l-78 48 38 24 c22 14 95 58 164 100 69 41 253 154 410 250 157 96 335 204 395 240 61 36 164 98 229 138 69 41 135 74 155 77 33 5 52 -5 189 -96 84 -56 155 -101 157 -101 3 0 5 55 5 123 l0 123 -127 90 c-618 439 -642 458 -662 531 -7 25 -11 294 -11 801 l0 763 113 -77 c61 -43 193 -135 293 -204z m-3238 -386 l22 -15 0 -709 0 -709 23 -12 c123 -65 1492 -917 1492 -929 0 -5 -112 -80 -250 -166 -267 -167 -725 -452 -865 -539 -47 -29 -152 -94 -234 -145 -82 -52 -166 -99 -185 -106 -46 -17 -96 -17 -141 0 -20 6 -234 133 -475 281 -242 148 -548 336 -680 416 -132 81 -252 159 -267 173 -15 15 -32 44 -38 66 -7 26 -10 265 -8 722 l3 683 27 47 c23 38 49 60 145 121 65 41 219 138 343 217 124 78 284 179 355 223 124 77 193 119 440 272 213 132 244 144 293 109z";

export function Num1Mark({ size = 16, tile = false }: { size?: number; tile?: boolean }) {
  const glyph = (
    <svg aria-hidden="true" width={size} height={size} viewBox="301 281 667 667">
      <g transform="translate(0,1254) scale(0.1,-0.1)">
        <path fill={tile ? "#fff" : "currentColor"} d={MARK} />
      </g>
    </svg>
  );
  return tile ? <span className="n1-mark-tile">{glyph}</span> : glyph;
}
