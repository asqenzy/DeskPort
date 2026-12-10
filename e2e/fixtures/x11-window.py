"""A real X11 window for the opt-in Linux desktop integration test."""

import os
from pathlib import Path
import tkinter as tk


root = tk.Tk()
root.title("DeskPort X11 test")
root.overrideredirect(True)
root.geometry("800x600+0+0")
root.configure(bg="#1d5e83")
entry = tk.Entry(root, width=48)
entry.place(relx=0.5, rely=0.5, anchor="center")


def receive(_event):
    Path(os.environ["DESKPORT_X11_RESULT"]).write_text(entry.get(), encoding="utf-8")
    root.configure(bg="#38b66b")


def ready():
    entry.focus_force()
    Path(os.environ["DESKPORT_X11_READY"]).touch()


entry.bind("<Return>", receive)
root.after(200, ready)
root.mainloop()
