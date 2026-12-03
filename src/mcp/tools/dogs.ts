import { z } from "zod";
import { assertRange, date, decodeBase64, done, id, tool, ToolInputError, type AnyTool } from "../define";

/** Dog profiles and dog activity statistics. The pet profile service is on gcx.garmin.com. */

const PETS = "https://gcx.garmin.com/family-api/profile-service/profile/pets";
const PET_PHOTO = "https://gcx.garmin.com/family-api/profile-service/profile/pet";
const DOG_STATS = "/fitnessstats-service/activity-animal/dog/stats";

const PHOTO_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif" };

const dogId = () => id("Dog id, from get_dogs");
const dogName = () => z.string().regex(/\S/, "Must not be blank");

const dogFields = {
  primary_breed_id: id("Breed id").optional().describe("Primary breed id, from get_dog_breeds"),
  secondary_breed_ids: z
    .array(id("Breed id"))
    .optional()
    .describe("Secondary breed ids, from get_dog_breeds. When updating, an empty list clears them."),
  gender: z.enum(["female", "male"]).optional().describe("Sex of the dog"),
  is_neutered: z.boolean().optional().describe("Whether the dog is neutered or spayed"),
  weight_grams: z.number().positive().optional().describe("Weight in grams, whatever the account's unit setting"),
  birthdate: date("Birth date").optional().describe("Birth date, YYYY-MM-DD"),
};

type DogFields = z.infer<z.ZodObject<typeof dogFields>> & { name?: string };

/** The given fields, keyed as Garmin names them. */
function dogChanges(a: DogFields): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (a.name !== undefined) fields.name = a.name;
  if (a.primary_breed_id !== undefined) fields.primaryBreedId = Number(a.primary_breed_id);
  if (a.secondary_breed_ids !== undefined) fields.secondaryBreedIds = a.secondary_breed_ids.map(Number);
  if (a.gender !== undefined) fields.gender = a.gender;
  if (a.is_neutered !== undefined) fields.isNeutered = a.is_neutered;
  if (a.weight_grams !== undefined) fields.weight = a.weight_grams;
  if (a.birthdate !== undefined) {
    fields.birthdate = a.birthdate;
    fields.birthdatePrecision = "day";
  }
  return fields;
}

export const dogsTools: AnyTool[] = [
  tool({
    name: "get_dogs",
    title: "Dog profiles",
    description: "The dog profiles on the account, with id, name, breed, sex, birth date, status and weight in grams.",
    toolset: "dogs",
    access: "read",
    input: {
      status: z.enum(["active", "retired"]).optional().describe("Only dogs with this status. Omit for all dogs."),
    },
    async run(a, { garmin }) {
      return garmin.get(PETS, { status: a.status });
    },
  }),

  tool({
    name: "get_dog",
    title: "One dog profile",
    description: "One dog's profile: name, breeds, sex, birth date, status and weight in grams.",
    toolset: "dogs",
    access: "read",
    input: { dog_id: dogId() },
    async run(a, { garmin }) {
      return garmin.get(`${PETS}/${a.dog_id}`);
    },
  }),

  tool({
    name: "get_dog_breeds",
    title: "Dog breeds",
    description: "Every dog breed Garmin knows, as a map of breed id to breed key. Use it to find breed ids for create_dog and update_dog.",
    toolset: "dogs",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get(`${PETS}/dog/breeds`);
    },
  }),

  tool({
    name: "get_dog_lifetime_stats",
    title: "Lifetime totals of dog activities",
    description: "Lifetime distance and duration totals of the activities recorded with dogs. Durations are milliseconds and distances centimetres.",
    toolset: "dogs",
    access: "read",
    input: {
      metrics: z
        .array(z.enum(["distance", "duration"]))
        .min(1)
        .default(["distance", "duration"])
        .describe("Totals to return. Defaults to both."),
    },
    async run(a, { garmin }) {
      return garmin.get(`${DOG_STATS}/lifetime`, { metric: [...new Set(a.metrics)] });
    },
  }),

  tool({
    name: "get_dog_stats",
    title: "Dog activity stats for a date range",
    description:
      "Activity totals for one or more dogs between two dates: one group per dog with its number of activities and the count, min, max, average and sum of duration (milliseconds) and distance (centimetres). A dog with no activity in the range is left out.",
    toolset: "dogs",
    access: "read",
    input: {
      dog_ids: z.array(dogId()).min(1).describe("Ids of the dogs, from get_dogs"),
      start_date: date("First day"),
      end_date: date("Last day"),
    },
    async run(a, { garmin }) {
      assertRange(a.start_date, a.end_date);
      return garmin.post(`${DOG_STATS}/bulk`, a.dog_ids.map(Number), {
        query: { startDate: a.start_date, endDate: a.end_date },
        safeRead: true, // a bulk lookup that Garmin takes as a POST
      });
    },
  }),

  tool({
    name: "get_dog_activities_enabled",
    title: "Dog activities feature status",
    description: "Whether the optional dog activities feature is switched on for the account.",
    toolset: "dogs",
    access: "read",
    input: {},
    async run(_a, { garmin }) {
      return garmin.get("/userprofile-service/userprofile/optional-feature/dog-activities");
    },
  }),

  tool({
    name: "create_dog",
    title: "Add a dog",
    description: "Create a dog profile and return it. Only the name is required; breed ids come from get_dog_breeds and weight is in grams.",
    toolset: "dogs",
    access: "write",
    input: { name: dogName().describe("The dog's name"), ...dogFields },
    async run(a, { garmin }) {
      const { name, ...rest } = a;
      return garmin.post(PETS, {
        name,
        primaryBreedId: null,
        secondaryBreedIds: null,
        gender: null,
        isNeutered: null,
        weight: null,
        birthdate: null,
        birthdatePrecision: null,
        ...dogChanges(rest),
      });
    },
  }),

  tool({
    name: "update_dog",
    title: "Edit a dog profile",
    description:
      "Change fields of a dog profile and return the updated dog. Only the given fields change. A retired dog cannot be edited; re-activate it with set_dog_status first.",
    toolset: "dogs",
    access: "write",
    input: { dog_id: dogId(), name: dogName().optional().describe("New name"), ...dogFields },
    async run(a, { garmin }) {
      const changes = dogChanges(a);
      if (Object.keys(changes).length === 0) throw new ToolInputError("Pass at least one field to change.");
      const current = await garmin.get<Record<string, any> | null>(`${PETS}/${a.dog_id}`);
      if (!current || typeof current !== "object" || Object.keys(current).length === 0) {
        throw new ToolInputError(`Dog ${a.dog_id} not found.`);
      }
      if (current.status === "retired") {
        throw new ToolInputError("A retired dog cannot be edited. Re-activate it first with set_dog_status (status: active).");
      }
      return garmin.put(`${PETS}/${a.dog_id}`, {
        name: current.name ?? null,
        primaryBreedId: current.primaryBreed?.id ?? null,
        secondaryBreedIds: (current.secondaryBreeds ?? []).map((breed: { id?: number } | null) => breed?.id ?? null),
        gender: current.gender ?? null,
        isNeutered: current.isNeutered ?? null,
        weight: current.weight ?? null,
        birthdate: current.birthdate ?? null,
        birthdatePrecision: current.birthdatePrecision ?? null,
        ...changes,
      });
    },
  }),

  tool({
    name: "set_dog_status",
    title: "Retire or re-activate a dog",
    description: "Set a dog's status to retired or back to active. A retired dog keeps its history but cannot be edited.",
    toolset: "dogs",
    access: "write",
    input: {
      dog_id: dogId(),
      status: z.enum(["active", "retired"]).describe("New status"),
    },
    async run(a, { garmin }) {
      const result = await garmin.put(`${PETS}/${a.dog_id}/status`, { status: a.status });
      return result ?? done(`Dog ${a.dog_id} is now ${a.status}.`);
    },
  }),

  tool({
    name: "delete_dog",
    title: "Delete a dog profile",
    description: "Permanently delete a dog profile. To keep the dog's history, retire it with set_dog_status instead.",
    toolset: "dogs",
    access: "delete",
    input: { dog_id: dogId() },
    async run(a, { garmin }) {
      const result = await garmin.delete(`${PETS}/${a.dog_id}`);
      return result ?? done(`Deleted dog ${a.dog_id}.`);
    },
  }),

  tool({
    name: "upload_dog_photo",
    title: "Set a dog's profile photo",
    description:
      "Upload or replace a dog's profile photo (PNG, JPEG or GIF). Returns the media id and photo URLs, which are presigned and expire after about 24 hours.",
    toolset: "dogs",
    access: "write",
    input: {
      dog_id: dogId(),
      filename: z
        .string()
        .regex(/\.(png|jpe?g|gif)$/i, "Use a .png, .jpg, .jpeg or .gif file")
        .describe("Name of the image file; its extension (png, jpg, jpeg or gif) sets the image type"),
      content_base64: z.string().min(1).describe("The image file, base64-encoded"),
    },
    async run(a, { garmin }) {
      const extension = a.filename.split(".").pop()!.toLowerCase();
      const result = await garmin.upload(`${PET_PHOTO}/${a.dog_id}/photo`, {
        field: "photo",
        filename: `pet-profile-photo.${extension}`,
        contentType: PHOTO_TYPES[extension],
        data: decodeBase64(a.content_base64),
      });
      return result ?? done(`Uploaded a photo for dog ${a.dog_id}.`);
    },
  }),
];
