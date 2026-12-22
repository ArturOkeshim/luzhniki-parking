import {
  formatForeignPlateInput,
  isForeignPlateValid,
  isRussianPlateValid,
  normalizeRussianPlate,
} from "./parking-plate";

export function parkingPlateFromRequest(input: {
  plate?: unknown;
  foreignPlate?: unknown;
}): { plate: string; foreignPlate: boolean } | { error: string } {
  const foreignPlate = input.foreignPlate === true && !isRussianPlateValid(input.plate);
  const plate = foreignPlate
    ? formatForeignPlateInput(input.plate)
    : normalizeRussianPlate(input.plate);
  if (foreignPlate ? !isForeignPlateValid(plate) : !isRussianPlateValid(plate)) {
    return {
      error: foreignPlate
        ? "Введите иностранный номер без пробелов."
        : "Введите госномер в формате А000АА77 или А000АА777. Буквы можно вводить русскими или английскими.",
    };
  }
  return { plate, foreignPlate };
}
