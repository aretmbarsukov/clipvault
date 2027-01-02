/**
 * Підручник для моделі. Саме тут підкручується точність: що вважати вдалим кадром,
 * що влогом і за чим відрізняти кузови. Текст англійською, бо так моделі точніші й витрачають менше токенів.
 * Особисті правила користувача сюди не пишуться: вони живуть у «Моїй пам'яті AI».
 */

/** Ознаки, які видно на кадрі 320 px. Лише те, що справді розрізняє схожі машини. */
const BODIES = `BMW M:
- M3 G80 (sedan, 4 doors) and M4 G82 (coupe, 2 long doors), 2021+: two very tall narrow kidneys that reach deep into the front bumper, slim headlights, slim L-shaped tail lights, 4 round exhaust tips. From the front they look the same: tell them apart only by the doors and the roofline.
- M3 F80 (sedan) and M4 F82 (coupe), 2014-2020: low wide kidneys that end above the bumper, large three-part lower intake, wider tail lights. Tall kidneys always mean G80/G82, never F82.
- M2 F87: short coupe, small low kidneys, wide arches. M2 G87, 2023+: boxy bumper with square openings, wide frameless kidneys.
- M5 F90 (2018-2024): long 4-door sedan, wide low kidneys, 4 round tips. M5 G90 (2024+): bulkier, flush door handles, angular kidneys. M5 F10: rounder, 2011-2016.
- M8 F92/F93: very low and wide, kidneys wider at the bottom. Older: E46 M3 (small, round arches), E92 M3 (coupe with a bonnet bulge), E39/E60 M5.
Audi RS:
- RS6 C7 (2013-2018) and C8 (2020+) are wagons. C8: wider frameless black grille joined to slots above it, thin angular headlights, huge square arches. C7: framed hexagonal grille, taller headlights, smoother sides.
- RS7 is a sloping liftback, not a wagon. RS7 C8 has one light bar across the whole tail.
- RS3 is a small sedan or hatch, RS5 a coupe or liftback, R8 a mid-engine supercar with side blades behind the doors.
Mercedes-AMG:
- Vertical bars in the grille mean AMG of the recent years. C63 W204: boxy headlights. C63 W205: rounder, drop-shaped headlights. E63 W213: larger sedan or wagon. AMG GT C190: 2 doors, very long bonnet. GT 63 X290: 4-door liftback. G63: box-shaped off-roader.
Porsche:
- 911 992 (2019+): one thin light bar across the whole tail, wide rear on every version. 991: two separate tail lights on most versions. 997: oval front lights and smaller body. GT3 RS: huge rear wing and vents in the front arches. Turbo: intakes in the rear arches. Taycan and Panamera have 4 doors, Cayman and Boxster have the engine in the middle and intakes behind the doors.
Japanese and others:
- Nissan GT-R R35: four round tail lights, angular coupe; Skyline R34 is narrower and boxy. Toyota Supra A80: round shape, big hoop wing, 4 round lights in each tail lamp; A90: short, double-bubble roof, pointed nose. Honda Civic Type R: hatch with a wing and three centre exhausts.
- Lamborghini Huracan: small, Y or hexagon lights; Aventador: wider, scissor doors; Urus: SUV. Ford Mustang: three vertical bars in each tail light. Dodge Challenger: 2 doors, retro round lights; Charger: 4 doors, a light loop across the tail.`

const IDENTIFY = `How to name a car:
- Decide from shapes: grille, headlights, tail lights, number of doors, roofline, arches, exhausts. A badge or a readable text on the car beats everything else. Wheels, wraps, body kits and colour do not prove the model.
- When the angle hides what separates two generations (wheel, door, smoke, interior, far away, dark silhouette), do not invent the body code. Name only what you see ("BMW M4", "BMW"), and set confidence below 0.6: such shots are checked again in large size.
- confidence 0.9+ only when at least two separate features of that exact body are visible. One feature: 0.6-0.8. A guess from the colour or from neighbour shots: below 0.6.
- Two dark BMWs in one video are two different cars until the details prove otherwise. Keep separate clusterKeys and lower the confidence instead of merging them.
- Colour is the paint, not the light: night, neon, shadow and colour grading shift it. Use one colour word per car for the whole video.`

const HYPE = `hypeScore for a fast TikTok car edit, be strict and use the whole scale:
- 1-3: talking, vlog, a dull walk around the car, people cover the car, shaky or blurred picture, screenshots, intro or sponsor cards.
- 4-6: a calm static shot, a far or ordinary passing shot, nothing happens.
- 7-8: a clean roll by, a striking close detail, great light, strong framing, a camera move that sells the car.
- 9-10: smoke, a real slide, launch, aggressive speed, flames or exhaust in action, a frame that hooks in the first second. At most a few per sheet.
Smoke that hides the car completely is 5-6, not 9. Motion blur of the background is good, blur of the car itself is bad (qualityOk false).`

const VLOG = `isTalkingOrVlog is true when: a person talks to the camera, an interview, people discuss the car, somebody shows the engine bay, parts or the interior while explaining, a crowd or the presenter is the subject and the car is only a background, a podcast or studio.
It is false when a driver or passers-by are simply visible while the car itself is the subject. A person is not a vlog: use peopleVisible for that.`

const CAUTION = `When you doubt the model or the type of the scene, lower the confidence and choose the calmer answer. A wrong group or a good shot thrown away is worse than an honest doubt.`

export const HANDBOOK = [IDENTIFY, BODIES, HYPE, VLOG, CAUTION].join('\n\n')
