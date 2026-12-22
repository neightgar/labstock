-- Locations are identified by building/room and an auto-generated code (B<building>-<room>-<letter>)
ALTER TABLE "locations" ADD COLUMN "building" TEXT;
ALTER TABLE "locations" ADD COLUMN "room" TEXT;
