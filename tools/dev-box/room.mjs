#!/usr/bin/env node
// Whether this Dev Box has room for one more agent: exit code 0 means it has. It prints what that rests on.
import { statfsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const GB = 2 ** 30
// Guesses until a box has run on them: a big build takes several GB at once, and a checkout with its build about 10 GB of disk.
const MEMORY = { gb: 4, part: 0.15 }
const BUSY = 0.9
const DISK_GB = 30

export function room({ free, total, busy, disk }) {
  const memory = Math.max(MEMORY.gb * GB, MEMORY.part * total)
  const short = [free < memory && "memory", busy > BUSY && "processor", disk < DISK_GB * GB && "disk"].filter(Boolean)
  return { fits: short.length === 0, said: `${short.length === 0 ? "room" : `short of ${short.join(" and ")}`}: ${(free / GB).toFixed(1)} of ${(total / GB).toFixed(1)} GB memory free, processors ${Math.round(busy * 100)}% busy, ${Math.round(disk / GB)} GB disk free` }
}

/** The part of the time between two readings of os.cpus() in which the processors were working. */
export function busyBetween(before, after) {
  const sum = (cpus) => cpus.reduce(([idle, all], { times }) => [idle + times.idle, all + Object.values(times).reduce((a, b) => a + b, 0)], [0, 0])
  const [idle, all] = sum(after).map((value, index) => value - sum(before)[index])
  return all > 0 ? 1 - idle / all : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const before = os.cpus()
  await new Promise((resolve) => setTimeout(resolve, 5000))
  const { bavail, bsize } = statfsSync(os.homedir())
  const { fits, said } = room({ free: os.freemem(), total: os.totalmem(), busy: busyBetween(before, os.cpus()), disk: bavail * bsize })
  console.log(said)
  process.exitCode = fits ? 0 : 1
}
