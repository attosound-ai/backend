defmodule ChatService.Conversations.RowCopiesTest do
  use ExUnit.Case, async: true

  alias ChatService.Conversations.RowCopies

  @chat "5c1a27f2-a446-4279-8583-e3285a0f50d3"
  @other "ceb7eb06-ec35-4524-aef3-8367b217246e"

  defp row(conversation_id, iso, hidden) do
    {:ok, at, 0} = DateTime.from_iso8601(iso)
    %{"conversation_id" => conversation_id, "updated_at" => at, "hidden" => hidden}
  end

  # The rows Anthony's representative account had on Dec 31 2026 for one
  # chat: the newest hidden by his delete, two older copies still visible.
  defp anthony_rows do
    [
      row(@chat, "2026-12-22T17:44:17.903Z", true),
      row(@other, "2026-12-11T04:06:33.809Z", true),
      row(@chat, "2026-12-13T05:19:43.849Z", false),
      row(@chat, "2026-12-05T22:29:31.203Z", false),
      row(@other, "2026-11-26T13:21:54.222Z", false)
    ]
  end

  test "a deleted chat stays out of the list when older copies are visible" do
    visible =
      anthony_rows()
      |> RowCopies.newest_per_conversation()
      |> Enum.reject(&(&1["hidden"] == true))

    assert visible == []
  end

  test "the newest row of each chat is kept, newest first" do
    kept = RowCopies.newest_per_conversation(anthony_rows())

    assert Enum.map(kept, & &1["conversation_id"]) == [@chat, @other]
    assert Enum.all?(kept, &(&1["hidden"] == true))
  end

  test "order of the input does not matter" do
    kept = anthony_rows() |> Enum.reverse() |> RowCopies.newest_per_conversation()

    assert Enum.map(kept, &DateTime.to_iso8601(&1["updated_at"])) == [
             "2026-12-22T17:44:17.903Z",
             "2026-12-11T04:06:33.809Z"
           ]
  end

  test "split gives the newest row and every older copy" do
    {newest, stale} = RowCopies.split(anthony_rows(), @chat)

    assert DateTime.to_iso8601(newest["updated_at"]) == "2026-12-22T17:44:17.903Z"

    assert Enum.map(stale, &DateTime.to_iso8601(&1["updated_at"])) == [
             "2026-12-13T05:19:43.849Z",
             "2026-12-05T22:29:31.203Z"
           ]
  end

  test "split of a chat with no row" do
    assert RowCopies.split(anthony_rows(), "00000000-0000-0000-0000-000000000000") == {nil, []}
    assert RowCopies.split([], @chat) == {nil, []}
  end

  test "split matches uuids given as binaries or strings" do
    rows = [%{"conversation_id" => @chat, "updated_at" => ~U[2026-12-01 00:00:00Z]}]
    assert {%{}, []} = RowCopies.split(rows, @chat)
  end

  test "a chat with a single row has no stale copies" do
    rows = [row(@chat, "2026-12-22T17:44:17.903Z", false)]
    assert RowCopies.newest_per_conversation(rows) == rows
    assert {_, []} = RowCopies.split(rows, @chat)
  end
end
