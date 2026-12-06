import { agents, kept, listedRoom, live, reads, type ListedRoom } from "$lib/api";

/** Channels and Solo rooms, fetched once and kept current from the live socket's room events. */
class RoomDirectory {
  private get kept() {
    return kept(reads.rooms());
  }

  private started = false;

  get list(): ListedRoom[] {
    return this.kept.value ?? [];
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.kept.open();
    live.on((event) => {
      if (event.type !== "room") return;
      const room = listedRoom(event.room);
      // A GET /api/rooms on its way may have left the server before this event, so the change goes on top of its answer too (`Kept.change`).
      this.kept.change((list) => {
        const index = list.findIndex((r) => r.id === room.id);
        if (index >= 0 && JSON.stringify(list[index]) === JSON.stringify(room)) return list;
        return index >= 0 ? list.map((r, i) => (i === index ? room : r)) : [...list, room];
      });
    });
  }
}

const roomDirectory = new RoomDirectory();

export const directory = {
  get agents() {
    return agents.list;
  },
  /** Channels and Solo rooms, archived and closed ones too. */
  get rooms() {
    roomDirectory.start();
    return roomDirectory.list;
  },
  /** Channels only, for the # typeahead and mention chips. */
  get channels() {
    roomDirectory.start();
    return roomDirectory.list.filter((r) => r.kind === "channel");
  },
  room(id: string): ListedRoom | undefined {
    roomDirectory.start();
    return roomDirectory.list.find((r) => r.id === id);
  },
};
